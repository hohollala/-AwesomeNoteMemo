package app.nodememo.tablet;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

public final class MainActivity extends Activity {
    private static final String HOST = "nodememo.local";
    private static final int OPEN_FILE = 1;
    private static final int SAVE_FILE = 2;
    private static final int MAX_DATA = 48 * 1024 * 1024;
    private static final int SQLITE_LIMIT = 16 * 1024 * 1024;
    private static final int BOARD_APPLICATION_ID = 0x4E4D4244;
    private static final String BOARD_SCHEMA = "CREATE TABLE board_export (part INTEGER PRIMARY KEY, payload BLOB NOT NULL)";
    private WebView web;
    private Database database;
    private ValueCallback<Uri[]> fileResult;
    private byte[] pendingFile;

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        database = new Database(this);
        web = new WebView(this);
        web.setBackgroundColor(0xff0a0a0a);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(false);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(true);
        web.getSettings().setBlockNetworkLoads(false);
        web.getSettings().setSupportMultipleWindows(false);
        if (android.os.Build.VERSION.SDK_INT >= 26) web.getSettings().setSafeBrowsingEnabled(true);
        web.addJavascriptInterface(new Bridge(), "NodeMemoAndroid");
        web.setWebViewClient(new WebViewClient() {
            @Override public void onReceivedError(WebView view, WebResourceRequest request,
                    android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) android.util.Log.w("NodeMemo", "WebView: " + error.getDescription());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isApp(url)) return false;
                if (request.isForMainFrame() && request.hasGesture()
                        && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, url)); }
                    catch (android.content.ActivityNotFoundException ignored) {
                        Toast.makeText(MainActivity.this, "링크를 열 브라우저가 없습니다.", Toast.LENGTH_SHORT).show();
                    }
                }
                return true;
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (!isApp(url) || !"GET".equals(request.getMethod())) return missing();
                String path = url.getPath();
                if (path == null || "/".equals(path)) path = "/index.html";
                boolean icon = "/app-icon.png".equals(path);
                if (!icon && !path.matches("/[a-zA-Z0-9/_-]+(?:\\.[a-zA-Z0-9_-]+)*\\.(?:html|js|css)")) return missing();
                String mime = path.endsWith(".html") ? "text/html"
                    : path.endsWith(".css") ? "text/css" : icon ? "image/png" : "application/javascript";
                try {
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Content-Security-Policy",
                        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
                        + "img-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'");
                    headers.put("X-Content-Type-Options", "nosniff");
                    return new WebResourceResponse(mime, icon ? null : "UTF-8", 200, "OK", headers, getAssets().open("web" + path));
                } catch (IOException error) { return missing(); }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileResult != null) fileResult.onReceiveValue(null);
                fileResult = callback;
                try {
                    startActivityForResult(params.createIntent(), OPEN_FILE);
                    return true;
                } catch (android.content.ActivityNotFoundException error) {
                    fileResult = null;
                    callback.onReceiveValue(null);
                    return true;
                }
            }
        });
        setContentView(web);
        if (savedState == null || web.restoreState(savedState) == null) web.loadUrl("https://" + HOST + "/index.html");
    }

    private static boolean isApp(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost())
            && uri.getPort() == -1 && uri.getUserInfo() == null;
    }

    private static WebResourceResponse missing() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(),
            new ByteArrayInputStream(new byte[0]));
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        web.saveState(state);
    }

    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == OPEN_FILE && fileResult != null) {
            ValueCallback<Uri[]> callback = fileResult;
            fileResult = null;
            callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        } else if (request == SAVE_FILE) {
            byte[] bytes = pendingFile;
            pendingFile = null;
            if (result != RESULT_OK || data == null || data.getData() == null || bytes == null) return;
            Uri destination = data.getData();
            new Thread(() -> {
                try (OutputStream file = getContentResolver().openOutputStream(destination, "wt")) {
                    if (file == null) throw new IOException();
                    file.write(bytes);
                } catch (IOException | SecurityException error) {
                    runOnUiThread(() -> Toast.makeText(this, "파일을 저장할 수 없습니다.", Toast.LENGTH_LONG).show());
                }
            }).start();
        }
    }

    final class Bridge {
        @JavascriptInterface public String transact(String method, String path, String body) {
            try {
                if (body != null && body.length() > MAX_DATA) throw new JSONException("보드가 너무 큽니다.");
                Object result;
                if ("GET".equals(method) && path.isEmpty()) result = database.list();
                else if ("GET".equals(method) && "/appearance".equals(path)) result = database.appearance();
                else if ("PUT".equals(method) && "/appearance".equals(path)) result = database.saveAppearance(new JSONObject(body));
                else if ("PUT".equals(method) && "/order".equals(path)) result = database.reorder(new JSONObject(body));
                else if ("POST".equals(method) && "/boards".equals(path)) result = database.create(new JSONObject(body));
                else if ("GET".equals(method) && path.matches("/boards/[^/]+/sqlite")) {
                    result = exportBoard(Uri.decode(path.split("/")[2]));
                } else if ("POST".equals(method) && "/import-sqlite".equals(path)) {
                    result = importBoard(new JSONObject(body).getString("file"));
                }
                else if ("PUT".equals(method) && path.startsWith("/boards/")) {
                    result = database.save(Uri.decode(path.substring("/boards/".length())), new JSONObject(body));
                } else if ("DELETE".equals(method) && path.matches("/boards/[^/]+")) {
                    result = database.delete(Uri.decode(path.substring("/boards/".length())), new JSONObject(body));
                } else throw new JSONException("알 수 없는 저장 명령입니다.");
                return new JSONObject().put("ok", true).put("data", result).toString();
            } catch (JSONException error) {
                return failure(error.getMessage());
            } catch (android.database.SQLException error) {
                return failure("SQLite에 저장할 수 없습니다. 기기의 저장 공간을 확인해 주세요.");
            } catch (IOException | IllegalArgumentException error) {
                return failure("보드 SQLite 파일을 읽거나 쓸 수 없습니다.");
            }
        }

        @JavascriptInterface public void exportMarkdown(String filename, String text) {
            if (text.length() > MAX_DATA) return;
            saveFile(filename, "text/markdown", text.getBytes(StandardCharsets.UTF_8));
        }

        @JavascriptInterface public void exportSqlite(String filename, String content) {
            try {
                saveFile(filename, "application/vnd.sqlite3", decodeSqlite(content));
            } catch (JSONException | IllegalArgumentException error) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "SQLite 파일을 저장할 수 없습니다.", Toast.LENGTH_LONG).show());
            }
        }

        private void saveFile(String filename, String type, byte[] bytes) {
            runOnUiThread(() -> {
                if (pendingFile != null) return;
                pendingFile = bytes;
                Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType(type);
                intent.putExtra(Intent.EXTRA_TITLE, filename);
                try { startActivityForResult(intent, SAVE_FILE); }
                catch (android.content.ActivityNotFoundException error) {
                    pendingFile = null;
                    Toast.makeText(MainActivity.this, "파일 저장 창을 열 수 없습니다.", Toast.LENGTH_SHORT).show();
                }
            });
        }

        private String failure(String message) {
            try { return new JSONObject().put("ok", false).put("error", message).toString(); }
            catch (JSONException impossible) { return "{\"ok\":false}"; }
        }
    }

    private static byte[] decodeSqlite(String content) throws JSONException {
        if (content.length() > 4 * ((SQLITE_LIMIT + 2) / 3))
            throw new JSONException("SQLite 파일은 16MB까지 가져올 수 있습니다.");
        byte[] bytes = Base64.decode(content, Base64.NO_WRAP);
        byte[] header = "SQLite format 3\0".getBytes(StandardCharsets.US_ASCII);
        if (bytes.length > SQLITE_LIMIT || !Arrays.equals(header, Arrays.copyOf(bytes, header.length)))
            throw new JSONException("올바른 보드 SQLite 파일을 선택해 주세요.");
        return bytes;
    }

    private JSONObject exportBoard(String id) throws IOException, JSONException {
        JSONObject board = database.get(database.getReadableDatabase(), id);
        byte[] payload = new JSONObject().put("name", board.getString("name"))
            .put("graph", board.getJSONObject("graph")).toString().getBytes(StandardCharsets.UTF_8);
        if (payload.length > SQLITE_LIMIT) throw new JSONException("SQLite 파일은 16MB까지 저장할 수 있습니다.");
        File temporary = File.createTempFile("board-", ".sqlite3", getCacheDir());
        try {
            try (SQLiteDatabase db = SQLiteDatabase.openOrCreateDatabase(temporary, null)) {
                db.execSQL("PRAGMA application_id = " + BOARD_APPLICATION_ID);
                db.setVersion(1);
                db.beginTransaction();
                try {
                    db.execSQL(BOARD_SCHEMA);
                    int index = 0;
                    for (int offset = 0; offset < payload.length; offset += 65536) {
                        byte[] chunk = Arrays.copyOfRange(payload, offset, Math.min(payload.length, offset + 65536));
                        db.execSQL("INSERT INTO board_export VALUES (?, ?)", new Object[] { index++, chunk });
                    }
                    db.setTransactionSuccessful();
                } finally { db.endTransaction(); }
            }
            if (temporary.length() > SQLITE_LIMIT) throw new JSONException("SQLite 파일은 16MB까지 저장할 수 있습니다.");
            try (FileInputStream input = new FileInputStream(temporary); ByteArrayOutputStream data = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[65536];
                for (int size; (size = input.read(buffer)) != -1;) data.write(buffer, 0, size);
                return new JSONObject().put("file", Base64.encodeToString(data.toByteArray(), Base64.NO_WRAP));
            }
        } finally { SQLiteDatabase.deleteDatabase(temporary); }
    }

    private JSONObject importBoard(String content) throws IOException, JSONException {
        byte[] file = decodeSqlite(content);
        File temporary = File.createTempFile("board-", ".sqlite3", getCacheDir());
        JSONObject board;
        try {
            try (FileOutputStream output = new FileOutputStream(temporary)) { output.write(file); }
            try (SQLiteDatabase db = SQLiteDatabase.openDatabase(temporary.getPath(), null, SQLiteDatabase.OPEN_READONLY,
                    corrupt -> {});
                 Cursor application = db.rawQuery("PRAGMA application_id", null);
                 Cursor schema = db.rawQuery("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'board_export'", null)) {
                if (!application.moveToFirst() || application.getInt(0) != BOARD_APPLICATION_ID || db.getVersion() != 1
                        || !schema.moveToFirst() || !BOARD_SCHEMA.equals(schema.getString(0))) {
                    throw new JSONException("NodeMemo에서 저장한 보드 SQLite 파일을 선택해 주세요.");
                }
                ByteArrayOutputStream payload = new ByteArrayOutputStream();
                try (Cursor chunks = db.rawQuery("SELECT part, payload FROM board_export ORDER BY part", null)) {
                    int index = 0;
                    while (chunks.moveToNext()) {
                        byte[] chunk = chunks.getBlob(1);
                        if (chunks.getLong(0) != index++ || chunk == null || chunk.length == 0 || chunk.length > 65536
                                || payload.size() + chunk.length > SQLITE_LIMIT)
                            throw new JSONException("보드 SQLite 데이터가 손상됐습니다.");
                        payload.write(chunk);
                    }
                }
                board = new JSONObject(StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(payload.toByteArray())).toString());
            }
        } catch (android.database.SQLException error) {
            throw new JSONException("보드 SQLite 파일을 읽을 수 없습니다.");
        } finally { SQLiteDatabase.deleteDatabase(temporary); }
        return database.create(new JSONObject().put("id", UUID.randomUUID().toString())
            .put("name", board.get("name")).put("graph", board.getJSONObject("graph")));
    }

    static final class Database extends SQLiteOpenHelper {
        private static final String BOARD_ORDER = " ORDER BY position IS NULL, position, rowid";

        Database(Context context) { super(context, "workspace.sqlite3", null, 3); }

        @Override public void onCreate(SQLiteDatabase db) {
            db.execSQL("CREATE TABLE boards (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
                + "graph TEXT NOT NULL, receipts TEXT NOT NULL, revision INTEGER NOT NULL, position INTEGER)");
            createAppearance(db);
        }

        @Override public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
            if (oldVersion < 2) createAppearance(db);
            if (oldVersion < 3) db.execSQL("ALTER TABLE boards ADD COLUMN position INTEGER");
        }

        private void createAppearance(SQLiteDatabase db) {
            db.execSQL("CREATE TABLE appearance (id INTEGER PRIMARY KEY CHECK (id = 1), "
                + "theme TEXT NOT NULL CHECK (theme IN ('dark', 'light')))");
        }

        JSONObject appearance() throws JSONException {
            try (Cursor row = getReadableDatabase().rawQuery("SELECT theme FROM appearance WHERE id = 1", null)) {
                return new JSONObject().put("theme", row.moveToFirst() ? row.getString(0) : "dark");
            }
        }

        JSONObject saveAppearance(JSONObject payload) throws JSONException {
            String theme = payload.optString("theme");
            if (!"light".equals(theme) && !"dark".equals(theme)) {
                throw new JSONException("테마는 dark 또는 light여야 합니다.");
            }
            getWritableDatabase().execSQL("INSERT OR REPLACE INTO appearance (id, theme) VALUES (1, ?)",
                new String[] { theme });
            return new JSONObject().put("theme", theme);
        }

        private static final String BOARD_COLUMNS = "id, name, receipts, revision, length(CAST(graph AS BLOB))";

        private JSONObject board(SQLiteDatabase db, Cursor cursor) throws JSONException {
            String id = cursor.getString(0);
            ByteArrayOutputStream graph = new ByteArrayOutputStream();
            int length = cursor.getInt(4);
            for (int offset = 1; offset <= length; offset += 524288) {
                try (Cursor part = db.rawQuery("SELECT substr(CAST(graph AS BLOB), ?, 524288) FROM boards WHERE id = ?",
                        new String[] { Integer.toString(offset), id })) {
                    if (!part.moveToFirst()) throw new JSONException("보드를 찾을 수 없습니다.");
                    byte[] bytes = part.getBlob(0);
                    graph.write(bytes, 0, bytes.length);
                }
            }
            return new JSONObject().put("id", id).put("name", cursor.getString(1))
                .put("graph", new JSONObject(new String(graph.toByteArray(), StandardCharsets.UTF_8)))
                .put("aiImports", new JSONArray(cursor.getString(2))).put("revision", cursor.getInt(3));
        }

        JSONArray list() throws JSONException {
            JSONArray result = new JSONArray();
            SQLiteDatabase db = getReadableDatabase();
            try (Cursor cursor = db.rawQuery("SELECT " + BOARD_COLUMNS + " FROM boards" + BOARD_ORDER, null)) {
                while (cursor.moveToNext()) result.put(board(db, cursor));
            }
            return result;
        }

        JSONObject reorder(JSONObject payload) throws JSONException {
            JSONArray before = payload.getJSONArray("before");
            JSONArray after = payload.getJSONArray("after");
            if (before.length() != after.length()) throw new JSONException("보드 순서가 올바르지 않습니다.");
            SQLiteDatabase db = getWritableDatabase();
            db.beginTransaction();
            try {
                Set<String> remaining = new HashSet<>();
                try (Cursor cursor = db.rawQuery("SELECT id FROM boards" + BOARD_ORDER, null)) {
                    if (cursor.getCount() != before.length()) throw orderConflict();
                    while (cursor.moveToNext()) {
                        String id = cursor.getString(0);
                        if (!id.equals(before.get(cursor.getPosition()))) throw orderConflict();
                        remaining.add(id);
                    }
                }
                for (int index = 0; index < after.length(); index++) {
                    Object id = after.get(index);
                    if (!(id instanceof String) || !remaining.remove(id)) {
                        throw new JSONException("보드 순서가 올바르지 않습니다.");
                    }
                    db.execSQL("UPDATE boards SET position = ? WHERE id = ?", new Object[] { index, id });
                }
                JSONObject result = new JSONObject().put("order", after);
                db.setTransactionSuccessful();
                return result;
            } finally {
                db.endTransaction();
            }
        }

        private JSONException orderConflict() {
            return new JSONException("보드 목록이 변경됐습니다. 새로고침 후 다시 시도해 주세요.");
        }

        private JSONObject get(SQLiteDatabase db, String id) throws JSONException {
            try (Cursor cursor = db.rawQuery("SELECT " + BOARD_COLUMNS + " FROM boards WHERE id = ?", new String[] {id})) {
                if (!cursor.moveToFirst()) throw new JSONException("보드를 찾을 수 없습니다.");
                return board(db, cursor);
            }
        }

        JSONObject create(JSONObject payload) throws JSONException {
            String id = required(payload, "id");
            String name = required(payload, "name");
            JSONObject graph = payload.getJSONObject("graph");
            validate(graph);
            JSONArray receipts = payload.optJSONArray("aiImports");
            ContentValues values = new ContentValues();
            values.put("id", id); values.put("name", name); values.put("graph", graph.toString());
            values.put("receipts", receipts == null ? "[]" : receipts.toString()); values.put("revision", 1);
            SQLiteDatabase db = getWritableDatabase();
            db.insertOrThrow("boards", null, values);
            return get(db, id);
        }

        JSONObject save(String id, JSONObject payload) throws JSONException {
            JSONObject graph = payload.getJSONObject("graph");
            validate(graph);
            int revision = payload.getInt("revision");
            SQLiteDatabase db = getWritableDatabase();
            db.beginTransaction();
            try {
                JSONObject previous = get(db, id);
                if (previous.getInt("revision") != revision) {
                    throw new JSONException("다른 화면에서 보드가 변경됐습니다. 새로고침 후 다시 시도해 주세요.");
                }
                JSONArray receipts = previous.getJSONArray("aiImports");
                if (payload.has("receipt")) receipts.put(required(payload, "receipt"));
                ContentValues values = new ContentValues();
                values.put("graph", graph.toString()); values.put("receipts", receipts.toString());
                values.put("revision", revision + 1);
                db.update("boards", values, "id = ?", new String[] {id});
                JSONObject updated = get(db, id);
                db.setTransactionSuccessful();
                return updated;
            } finally { db.endTransaction(); }
        }

        JSONObject delete(String id, JSONObject payload) throws JSONException {
            Object revision = payload.get("revision");
            if (!(revision instanceof Integer || revision instanceof Long) || ((Number) revision).longValue() < 1)
                throw new JSONException("보드의 저장 버전이 필요합니다.");
            int removed = getWritableDatabase().delete("boards", "id = ? AND revision = ?",
                new String[] { id, revision.toString() });
            if (removed != 1) throw new JSONException("보드가 변경됐거나 이미 삭제됐습니다. 새로고침 후 다시 시도해 주세요.");
            return new JSONObject().put("id", id);
        }

        private static String required(JSONObject value, String key) throws JSONException {
            Object text = value.get(key);
            if (!(text instanceof String) || ((String) text).trim().isEmpty())
                throw new JSONException("값이 필요합니다: " + key);
            return (String) text;
        }

        private static void validate(JSONObject graph) throws JSONException {
            Object version = graph.opt("version");
            if (!Integer.valueOf(1).equals(version) && !"1.0".equals(version))
                throw new JSONException("지원하는 보드 버전이 아닙니다.");
            JSONArray nodes = graph.getJSONArray("nodes");
            JSONArray edges = graph.getJSONArray("edges");
            Set<String> ids = new HashSet<>();
            for (int i = 0; i < nodes.length(); i++) {
                JSONObject node = nodes.getJSONObject(i);
                String id = required(node, "id");
                required(node, node.isNull("title") ? "name" : "title");
                if (!ids.add(id)) throw new JSONException("중복 노드 ID가 있습니다.");
            }
            for (int i = 0; i < edges.length(); i++) {
                JSONObject edge = edges.getJSONObject(i);
                if (!ids.contains(required(edge, "from")) || !ids.contains(required(edge, "to")))
                    throw new JSONException("연결선에 없는 노드가 포함돼 있습니다.");
            }
        }
    }
}

