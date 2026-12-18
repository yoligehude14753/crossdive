package dev.crossdive.helper;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Zero-dependency JSON writer + minimal recursive-descent parser.
 *
 * Only what the helper protocol needs: flat objects for requests, nested values for
 * responses. Parsing is deliberately strict so a bad body cannot crash the server.
 */
final class Json {

    private Json() {}

    /* ------------------------------------------------------------------ *
     * Writing
     * ------------------------------------------------------------------ */

    static String quote(String s) {
        if (s == null) {
            return "null";
        }
        StringBuilder b = new StringBuilder(s.length() + 2);
        b.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                case '\b': b.append("\\b"); break;
                case '\f': b.append("\\f"); break;
                default:
                    if (c < 0x20 || c == 0x7f) {
                        b.append("\\u");
                        String hex = Integer.toHexString(c);
                        for (int p = hex.length(); p < 4; p++) {
                            b.append('0');
                        }
                        b.append(hex);
                    } else {
                        b.append(c);
                    }
            }
        }
        b.append('"');
        return b.toString();
    }

    static final class Obj {
        private final StringBuilder sb = new StringBuilder(128);
        private boolean first = true;

        Obj() {
            sb.append('{');
        }

        private Obj head(String key) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append(quote(key)).append(':');
            return this;
        }

        Obj put(String key, String value) {
            head(key);
            sb.append(quote(value));
            return this;
        }

        Obj put(String key, long value) {
            head(key);
            sb.append(value);
            return this;
        }

        Obj put(String key, boolean value) {
            head(key);
            sb.append(value);
            return this;
        }

        Obj put(String key, double value) {
            head(key);
            sb.append(number(value));
            return this;
        }

        Obj putNull(String key) {
            head(key);
            sb.append("null");
            return this;
        }

        /** Insert an already-serialized JSON fragment (array / object). */
        Obj raw(String key, String json) {
            head(key);
            sb.append(json == null ? "null" : json);
            return this;
        }

        String json() {
            return sb.toString() + "}";
        }
    }

    static String number(double d) {
        if (d == Math.rint(d) && !Double.isInfinite(d) && Math.abs(d) < 1e15) {
            return Long.toString((long) d);
        }
        return Double.toString(d);
    }

    static Obj obj() {
        return new Obj();
    }

    /* ------------------------------------------------------------------ *
     * Parsing
     * ------------------------------------------------------------------ */

    static Object parse(String text) {
        if (text == null) {
            return null;
        }
        Parser p = new Parser(text);
        p.skipWs();
        if (p.eof()) {
            return null;
        }
        Object value = p.value();
        p.skipWs();
        return value;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> asMap(Object value) {
        if (value instanceof Map) {
            return (Map<String, Object>) value;
        }
        return null;
    }

    static String str(Map<String, Object> map, String key) {
        if (map == null) {
            return null;
        }
        Object v = map.get(key);
        return v instanceof String ? (String) v : null;
    }

    static Integer integer(Map<String, Object> map, String key) {
        if (map == null) {
            return null;
        }
        Object v = map.get(key);
        if (v instanceof Number) {
            return Integer.valueOf(((Number) v).intValue());
        }
        if (v instanceof String) {
            try {
                return Integer.valueOf(Integer.parseInt(((String) v).trim()));
            } catch (NumberFormatException ignored) {
                return null;
            }
        }
        return null;
    }

    private static final class Parser {
        private final String s;
        private int i;

        Parser(String s) {
            this.s = s;
        }

        boolean eof() {
            return i >= s.length();
        }

        void skipWs() {
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
                    i++;
                } else {
                    break;
                }
            }
        }

        Object value() {
            skipWs();
            if (eof()) {
                throw new IllegalArgumentException("unexpected end of json");
            }
            char c = s.charAt(i);
            switch (c) {
                case '{': return object();
                case '[': return array();
                case '"': return string();
                case 't': expect("true"); return Boolean.TRUE;
                case 'f': expect("false"); return Boolean.FALSE;
                case 'n': expect("null"); return null;
                default: return number();
            }
        }

        private void expect(String word) {
            if (!s.startsWith(word, i)) {
                throw new IllegalArgumentException("bad literal at " + i);
            }
            i += word.length();
        }

        private Map<String, Object> object() {
            Map<String, Object> out = new LinkedHashMap<String, Object>();
            i++; // {
            skipWs();
            if (!eof() && s.charAt(i) == '}') {
                i++;
                return out;
            }
            while (true) {
                skipWs();
                if (eof() || s.charAt(i) != '"') {
                    throw new IllegalArgumentException("expected key at " + i);
                }
                String key = string();
                skipWs();
                if (eof() || s.charAt(i) != ':') {
                    throw new IllegalArgumentException("expected ':' at " + i);
                }
                i++;
                out.put(key, value());
                skipWs();
                if (eof()) {
                    throw new IllegalArgumentException("unterminated object");
                }
                char c = s.charAt(i++);
                if (c == '}') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("expected ',' or '}' at " + (i - 1));
                }
            }
        }

        private List<Object> array() {
            List<Object> out = new ArrayList<Object>();
            i++; // [
            skipWs();
            if (!eof() && s.charAt(i) == ']') {
                i++;
                return out;
            }
            while (true) {
                out.add(value());
                skipWs();
                if (eof()) {
                    throw new IllegalArgumentException("unterminated array");
                }
                char c = s.charAt(i++);
                if (c == ']') {
                    return out;
                }
                if (c != ',') {
                    throw new IllegalArgumentException("expected ',' or ']' at " + (i - 1));
                }
            }
        }

        private String string() {
            i++; // opening quote
            StringBuilder b = new StringBuilder();
            while (true) {
                if (eof()) {
                    throw new IllegalArgumentException("unterminated string");
                }
                char c = s.charAt(i++);
                if (c == '"') {
                    return b.toString();
                }
                if (c != '\\') {
                    b.append(c);
                    continue;
                }
                if (eof()) {
                    throw new IllegalArgumentException("unterminated escape");
                }
                char e = s.charAt(i++);
                switch (e) {
                    case '"': b.append('"'); break;
                    case '\\': b.append('\\'); break;
                    case '/': b.append('/'); break;
                    case 'b': b.append('\b'); break;
                    case 'f': b.append('\f'); break;
                    case 'n': b.append('\n'); break;
                    case 'r': b.append('\r'); break;
                    case 't': b.append('\t'); break;
                    case 'u':
                        if (i + 4 > s.length()) {
                            throw new IllegalArgumentException("bad \\u escape");
                        }
                        b.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                        i += 4;
                        break;
                    default:
                        throw new IllegalArgumentException("bad escape \\" + e);
                }
            }
        }

        private Object number() {
            int start = i;
            if (!eof() && (s.charAt(i) == '-' || s.charAt(i) == '+')) {
                i++;
            }
            boolean fraction = false;
            while (!eof()) {
                char c = s.charAt(i);
                if (c >= '0' && c <= '9') {
                    i++;
                } else if (c == '.' || c == 'e' || c == 'E' || c == '-' || c == '+') {
                    fraction = true;
                    i++;
                } else {
                    break;
                }
            }
            if (start == i) {
                throw new IllegalArgumentException("expected value at " + start);
            }
            String raw = s.substring(start, i);
            try {
                if (!fraction) {
                    return Long.valueOf(Long.parseLong(raw));
                }
                return Double.valueOf(Double.parseDouble(raw));
            } catch (NumberFormatException nfe) {
                throw new IllegalArgumentException("bad number '" + raw + "'");
            }
        }
    }
}
