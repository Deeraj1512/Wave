package com.deeraj.wave;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Wave's on-device loopback media proxy — the CORS-free pipe between
 * googlevideo and the WebView's &lt;audio&gt; element.
 *
 * WHY THIS EXISTS: googlevideo sends NO Access-Control-Allow-Origin headers
 * (probed live + community-confirmed; see also node-ytdl-core issue #75), so
 * Chromium taints — outputs SILENCE from — any Web-Audio graph fed a direct
 * stream. Without this pipe, the 10-band EQ, loudness normalization, fades and
 * the dual-speaker centering stage could never be heard in the APK; audio would
 * always bypass them (or go silent when routed). This server re-serves the
 * very same bytes on 127.0.0.1 WITH the CORS header; the element loads
 * http://127.0.0.1:&lt;port&gt;/stream?url=&lt;absolute stream url&gt; and Web Audio works.
 *
 * It transports bytes only — every bit of audio processing stays in the
 * WebView. WaveAudioPlugin.audioProxy() starts it lazily on first playback.
 *
 * Design: a raw ServerSocket (zero dependencies), bound to 127.0.0.1 ONLY,
 * upstream host allowlist (googlevideo), Range passthrough (element seeking
 * depends on it), status/header passthrough (a 403 from an expired URL must
 * reach the element so the player's re-resolve path fires), one thread per
 * connection (a media loader opens a few concurrent ranged requests).
 */
public final class AudioProxyServer {

    private static final AudioProxyServer INSTANCE = new AudioProxyServer();

    public static AudioProxyServer shared() {
        return INSTANCE;
    }

    private ServerSocket server;
    private ExecutorService pool;
    private int port = -1;

    private AudioProxyServer() {
    }

    /** Start (idempotent) and return the bound port, or -1 on failure. */
    public synchronized int start() {
        if (server != null && !server.isClosed() && port > 0) return port;
        stop();
        try {
            server = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
            port = server.getLocalPort();
            pool = Executors.newCachedThreadPool(runnable -> {
                Thread t = new Thread(runnable, "wave-proxy");
                t.setDaemon(true);
                return t;
            });
            final ServerSocket s = server;
            final ExecutorService exec = pool;
            Thread acceptor = new Thread(() -> {
                while (!s.isClosed()) {
                    try {
                        final Socket client = s.accept();
                        exec.execute(() -> handle(client));
                    } catch (java.net.SocketException e) {
                        return; // socket closed while stopping — exit quietly
                    } catch (Exception e) {
                        // TRANSIENT accept failure (EMFILE under the media loader's
                        // burst of ranged requests) must NOT kill the acceptor —
                        // batch26's `return` left the server bound but deaf: every
                        // later element load timed out and the ladder fell to the
                        // embed while the proxy port still looked valid. Back off
                        // briefly and keep accepting.
                        try {
                            Thread.sleep(50);
                        } catch (InterruptedException ie) {
                            return;
                        }
                    }
                }
            }, "wave-proxy-accept");
            acceptor.setDaemon(true);
            acceptor.start();
            return port;
        } catch (Exception e) {
            stop();
            return -1;
        }
    }

    public synchronized void stop() {
        try {
            if (server != null && !server.isClosed()) server.close();
        } catch (Exception ignored) {
        }
        if (pool != null) pool.shutdownNow();
        server = null;
        pool = null;
        port = -1;
    }

    // ── one connection ──────────────────────────────────────────────────────────

    private void handle(Socket client) {
        HttpURLConnection conn = null;
        try {
            client.setTcpNoDelay(true);
            String request = readRequest(client.getInputStream());
            if (request == null) return;
            String[] lines = request.split("\r\n");
            String[] parts = lines[0].split(" ");
            String method = parts.length > 0 ? parts[0] : "GET";
            String target = parts.length > 1 ? parts[1] : "";

            if ("OPTIONS".equalsIgnoreCase(method)) {
                // CORS preflight — harmless to always answer correctly
                writeHead(client, 204, "No Content", null, null, null);
                return;
            }
            if (!target.startsWith("/stream?url=")) {
                writeHead(client, 404, "Not Found", null, null, null);
                return;
            }
            String upstream;
            try {
                // URLDecoder.decode(String, Charset) needs Java 10 — the String/UTF-8
                // form exists since Java 1.4 and desugars everywhere
                upstream = URLDecoder.decode(target.substring("/stream?url=".length()), "UTF-8");
            } catch (Exception e) {
                writeHead(client, 400, "Bad Request", null, null, null);
                return;
            }
            if (!isAllowedUpstream(upstream)) {
                // the proxy is a private pipe for Wave's own resolved streams
                writeHead(client, 403, "Forbidden", null, null, null);
                return;
            }

            String range = null;
            for (String line : lines) {
                if (line.length() > 6 && line.regionMatches(true, 0, "Range:", 0, 6)) {
                    range = line.substring(6).trim();
                }
            }

            URL u = new URL(upstream);
            conn = (HttpURLConnection) u.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            // 60s (was 30s): a slow cell network can stall the upstream mid-song —
            // at 30s the proxy cut healthy streams and the element errored
            conn.setReadTimeout(60000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android) Wave/1.0");
            if (range != null && !range.isEmpty()) conn.setRequestProperty("Range", range);

            int status = conn.getResponseCode();
            String contentType = conn.getHeaderField("Content-Type");
            String contentLength = conn.getHeaderField("Content-Length");
            String contentRange = conn.getHeaderField("Content-Range");
            writeHead(client, status, conn.getResponseMessage(), contentType, contentLength, contentRange);
            if ("HEAD".equalsIgnoreCase(method) || status >= 400) return;

            InputStream in = conn.getInputStream();
            if (in == null) return;
            OutputStream out = client.getOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                try {
                    out.flush();
                } catch (IOException e) {
                    return; // the element seeked away or closed — stop quietly
                }
            }
        } catch (Exception e) {
            // network noise, broken pipes on seeks — the element retries/reopens
        } finally {
            if (conn != null) try {
                conn.disconnect();
            } catch (Exception ignored) {
            }
            try {
                client.close();
            } catch (Exception ignored) {
            }
        }
    }

    /** Only Wave's own resolved stream hosts may ride the pipe. */
    private boolean isAllowedUpstream(String url) {
        try {
            URL u = new URL(url);
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            String host = u.getHost();
            if (host == null) return false;
            return host.equals("googlevideo.com") || host.endsWith(".googlevideo.com");
        } catch (Exception e) {
            return false;
        }
    }

    /** Read the request head (headers end at CRLFCRLF; GET has no body). */
    private String readRequest(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        byte[] buf = new byte[4096];
        int total = 0;
        while (total < 16384 && sb.indexOf("\r\n\r\n") < 0) {
            int n = in.read(buf);
            if (n <= 0) break;
            sb.append(new String(buf, 0, n, StandardCharsets.ISO_8859_1));
            total += n;
        }
        String s = sb.toString();
        int end = s.indexOf("\r\n\r\n");
        return end >= 0 ? s.substring(0, end) : (s.isEmpty() ? null : s);
    }

    /**
     * The response head. CORS headers ride EVERY response (a 206 for a seek
     * must be CORS-clean too, or the graph taints mid-song). Content-Length /
     * Content-Range passthrough keeps the element's seeking exact; with no
     * length the Connection: close delimits the body.
     */
    private void writeHead(Socket client, int status, String message, String contentType, String contentLength, String contentRange) throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(" ").append(message == null ? "" : message).append("\r\n");
        if (contentType != null) head.append("Content-Type: ").append(contentType).append("\r\n");
        if (contentLength != null) head.append("Content-Length: ").append(contentLength).append("\r\n");
        if (contentRange != null) head.append("Content-Range: ").append(contentRange).append("\r\n");
        head.append("Accept-Ranges: bytes\r\n");
        head.append("Access-Control-Allow-Origin: *\r\n");
        head.append("Access-Control-Allow-Headers: Range, Content-Type, Origin\r\n");
        head.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n");
        head.append("Access-Control-Expose-Headers: Content-Length, Content-Range\r\n");
        head.append("Connection: close\r\n\r\n");
        OutputStream out = client.getOutputStream();
        out.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        out.flush();
    }
}
