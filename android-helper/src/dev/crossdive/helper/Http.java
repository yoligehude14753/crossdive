package dev.crossdive.helper;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Minimal HTTP/1.1 server: one thread per connection, `Connection: close` responses,
 * just enough protocol to serve JSON, JPEG bytes and a long-lived multipart stream.
 *
 * Deliberately hand-written (no third-party dependency, no Android framework HTTP API)
 * because the helper runs from a bare .dex under `app_process`.
 */
final class Http {

    private static final int MAX_BODY = 1 << 20;
    private static final int MAX_HEADERS = 64;

    interface Route {
        void handle(Req req, Res res) throws Exception;
    }

    /* ------------------------------------------------------------------ *
     * Request / response
     * ------------------------------------------------------------------ */

    static final class Req {
        String method = "GET";
        String path = "/";
        String rawQuery = "";
        final Map<String, String> query = new HashMap<String, String>();
        final Map<String, String> headers = new HashMap<String, String>();
        byte[] body = new byte[0];

        String header(String name) {
            return headers.get(name.toLowerCase(Locale.ROOT));
        }

        String q(String name) {
            return query.get(name);
        }

        Integer qInt(String name) {
            String v = query.get(name);
            if (v == null || v.isEmpty()) {
                return null;
            }
            try {
                return Integer.valueOf(Integer.parseInt(v.trim()));
            } catch (NumberFormatException nfe) {
                return null;
            }
        }

        String bodyText() {
            return new String(body, StandardCharsets.UTF_8);
        }

        Map<String, Object> bodyJson() {
            if (body.length == 0) {
                return null;
            }
            Object parsed = Json.parse(bodyText());
            return Json.asMap(parsed);
        }
    }

    static final class Res {
        private final Socket socket;
        private final OutputStream out;
        boolean committed;

        Res(Socket socket, OutputStream out) {
            this.socket = socket;
            this.out = out;
        }

        void json(int status, String body) throws IOException {
            byte[] data = body == null ? new byte[0] : body.getBytes(StandardCharsets.UTF_8);
            Map<String, String> extra = new HashMap<String, String>();
            extra.put("Cache-Control", "no-store");
            send(status, "application/json; charset=utf-8", data, extra);
        }

        void bytes(int status, String contentType, byte[] data, Map<String, String> extra) throws IOException {
            send(status, contentType, data, extra);
        }

        void send(int status, String contentType, byte[] data, Map<String, String> extra) throws IOException {
            if (committed) {
                return;
            }
            committed = true;
            StringBuilder head = new StringBuilder(192);
            head.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
            if (contentType != null) {
                head.append("Content-Type: ").append(contentType).append("\r\n");
            }
            head.append("Content-Length: ").append(data == null ? 0 : data.length).append("\r\n");
            head.append("Connection: close\r\n");
            head.append("Access-Control-Allow-Origin: *\r\n");
            if (extra != null) {
                for (Map.Entry<String, String> e : extra.entrySet()) {
                    head.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
                }
            }
            head.append("\r\n");
            out.write(head.toString().getBytes(StandardCharsets.UTF_8));
            if (data != null && data.length > 0) {
                out.write(data);
            }
            out.flush();
        }

        /** Hand the raw socket over for streaming; caller writes body and closes. */
        OutputStream beginStream(String contentType, Map<String, String> extra) throws IOException {
            committed = true;
            StringBuilder head = new StringBuilder(192);
            head.append("HTTP/1.1 200 OK\r\n");
            head.append("Content-Type: ").append(contentType).append("\r\n");
            head.append("Cache-Control: no-store, no-cache, must-revalidate\r\n");
            head.append("Pragma: no-cache\r\n");
            head.append("Connection: close\r\n");
            head.append("Access-Control-Allow-Origin: *\r\n");
            if (extra != null) {
                for (Map.Entry<String, String> e : extra.entrySet()) {
                    head.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
                }
            }
            head.append("\r\n");
            out.write(head.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            return out;
        }

        void keepAliveHint(int seconds) {
            try {
                socket.setSoTimeout(seconds * 1000);
            } catch (Throwable ignored) {
                // best effort
            }
        }
    }

    static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 204: return "No Content";
            case 400: return "Bad Request";
            case 401: return "Unauthorized";
            case 404: return "Not Found";
            case 500: return "Internal Server Error";
            default: return "Status";
        }
    }

    /* ------------------------------------------------------------------ *
     * Server
     * ------------------------------------------------------------------ */

    static void serve(String host, int port, final Route router) throws IOException {
        ServerSocket server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(InetAddress.getByName(host), port), 32);
        Sys.log("listening on " + host + ":" + port);
        while (true) {
            final Socket socket;
            try {
                socket = server.accept();
            } catch (IOException ioe) {
                Sys.warn("accept failed", ioe);
                continue;
            }
            Thread worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    handle(socket, router);
                }
            }, "crossdive-http");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private static void handle(Socket socket, Route router) {
        OutputStream out = null;
        Res res = null;
        try {
            socket.setSoTimeout(15000);
            socket.setTcpNoDelay(true);
            out = socket.getOutputStream();
            res = new Res(socket, out);
            Req req = readRequest(socket.getInputStream());
            if (req == null) {
                return;
            }
            router.handle(req, res);
        } catch (SocketTimeoutException ste) {
            // idle client / dropped stream: nothing to report
        } catch (Throwable t) {
            Sys.warn("request failed", t);
            if (res != null && !res.committed) {
                try {
                    res.json(500, Json.obj()
                            .put("ok", false)
                            .put("error", Sys.describe(t))
                            .json());
                } catch (Throwable ignored) {
                    // client already gone
                }
            }
        } finally {
            try {
                socket.close();
            } catch (Throwable ignored) {
                // already closed
            }
        }
    }

    /* ------------------------------------------------------------------ *
     * Parsing
     * ------------------------------------------------------------------ */

    private static Req readRequest(InputStream in) throws IOException {
        String requestLine = readLine(in);
        if (requestLine == null || requestLine.isEmpty()) {
            return null;
        }
        String[] parts = requestLine.split(" ");
        if (parts.length < 2) {
            throw new IOException("malformed request line: " + requestLine);
        }
        Req req = new Req();
        req.method = parts[0].toUpperCase(Locale.ROOT);
        String target = parts[1];
        int qmark = target.indexOf('?');
        if (qmark >= 0) {
            req.path = target.substring(0, qmark);
            req.rawQuery = target.substring(qmark + 1);
            parseQuery(req);
        } else {
            req.path = target;
        }
        if (req.path.endsWith("/") && req.path.length() > 1) {
            req.path = req.path.substring(0, req.path.length() - 1);
        }

        for (int i = 0; i < MAX_HEADERS; i++) {
            String line = readLine(in);
            if (line == null || line.isEmpty()) {
                break;
            }
            int colon = line.indexOf(':');
            if (colon <= 0) {
                continue;
            }
            String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = line.substring(colon + 1).trim();
            req.headers.put(name, value);
        }

        String lenHeader = req.headers.get("content-length");
        int length = 0;
        if (lenHeader != null) {
            try {
                length = Integer.parseInt(lenHeader.trim());
            } catch (NumberFormatException nfe) {
                throw new IOException("bad Content-Length: " + lenHeader);
            }
        }
        if (length > MAX_BODY) {
            throw new IOException("body too large: " + length);
        }
        if (length > 0) {
            byte[] body = new byte[length];
            int read = 0;
            while (read < length) {
                int n = in.read(body, read, length - read);
                if (n < 0) {
                    break;
                }
                read += n;
            }
            req.body = body;
        }
        return req;
    }

    private static void parseQuery(Req req) {
        for (String pair : req.rawQuery.split("&")) {
            if (pair.isEmpty()) {
                continue;
            }
            int eq = pair.indexOf('=');
            if (eq < 0) {
                req.query.put(urlDecode(pair), "");
            } else {
                req.query.put(urlDecode(pair.substring(0, eq)), urlDecode(pair.substring(eq + 1)));
            }
        }
    }

    static String urlDecode(String s) {
        try {
            return java.net.URLDecoder.decode(s, "UTF-8");
        } catch (Throwable t) {
            return s;
        }
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(64);
        int b;
        while ((b = in.read()) >= 0) {
            if (b == '\n') {
                break;
            }
            if (b != '\r') {
                buf.write(b);
            }
            if (buf.size() > 8192) {
                throw new IOException("header line too long");
            }
        }
        if (b < 0 && buf.size() == 0) {
            return null;
        }
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }
}
