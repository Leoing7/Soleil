package dev.sshdeck.probe;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.view.WindowManager;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Offline emulator fixture. No RDP client, external address, or credential is needed. */
public final class ReceiverActivity extends Activity {
    private static final String TAG = "SoleilProbe";
    private static final Pattern TARGET = Pattern.compile("full address:s:127[.]0[.]0[.]1:([1-9][0-9]{0,4})");

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        final Intent intent = getIntent();
        final String caller = getCallingPackage();
        new Thread(() -> probe(caller, intent), "loopback-check").start();
    }

    private static void require(boolean condition) throws IOException {
        if (!condition) throw new IOException();
    }

    private void probe(String caller, Intent intent) {
        String step = "REQUEST";
        try {
            require("dev.sshdeck.android".equals(caller));
            require(Intent.ACTION_VIEW.equals(intent.getAction()));
            require("application/x-rdp".equals(intent.getType()) || "application/rdp".equals(intent.getType()));
            require((intent.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
            require((intent.getFlags() & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == 0);
            Uri uri = intent.getData();
            require(uri != null && "content".equals(uri.getScheme()));
            require("dev.sshdeck.android.rdp".equals(uri.getAuthority()));
            require(uri.getPath() != null && uri.getPath().matches("/connection/[a-f0-9-]{36}[.]rdp"));
            Log.i(TAG, "REQUEST PASS");

            step = "PROFILE";
            int port = readOnce(uri);
            Log.i(TAG, "PROFILE PASS");

            step = "ONCE";
            boolean denied = false;
            try (InputStream second = getContentResolver().openInputStream(uri)) {
                // A null stream means the provider crashed, which is not an access denial.
            } catch (FileNotFoundException | SecurityException expected) {
                denied = true;
            }
            require(denied);
            Log.i(TAG, "ONCE PASS");

            step = "ECHO";
            echo(port);
            Log.i(TAG, "ECHO PASS");
            Log.i(TAG, "DONE PASS");
            runOnUiThread(() -> { setResult(RESULT_OK); finish(); });
        } catch (Exception failed) {
            // Never log the intent, URI, connection file, socket endpoint, or exception.
            Log.e(TAG, step + " FAIL");
            runOnUiThread(() -> { setResult(RESULT_CANCELED); finish(); });
        }
    }

    private int readOnce(Uri uri) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        try (InputStream stream = getContentResolver().openInputStream(uri)) {
            require(stream != null);
            byte[] chunk = new byte[2048];
            int count;
            while ((count = stream.read(chunk)) != -1) {
                require(buffer.size() + count <= 65536);
                buffer.write(chunk, 0, count);
            }
        }
        String profile = new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        require(profile.startsWith("\uFEFF") && profile.endsWith("\r\n"));
        require(!profile.toLowerCase(Locale.ROOT).contains("password"));
        String[] rows = profile.substring(1).split("\r\n");
        Matcher target = TARGET.matcher(rows[0]);
        require(target.matches());
        int port = Integer.parseInt(target.group(1));
        require(port >= 1024 && port <= 65535);
        for (int i = 1; i < rows.length; i++) {
            require(!rows[i].toLowerCase(Locale.ROOT).startsWith("full address:"));
            require(rows[i].matches("[a-z ]+:[is]:[^\\p{Cntrl}\\u2028\\u2029]*"));
        }
        return port;
    }

    private static void echo(int port) throws IOException {
        byte[] request = "soleil-probe".getBytes(StandardCharsets.US_ASCII);
        try (Socket socket = new Socket()) {
            InetAddress loopback = InetAddress.getByAddress(new byte[] {127, 0, 0, 1});
            socket.connect(new InetSocketAddress(loopback, port), 4000);
            socket.setSoTimeout(8000);
            socket.getOutputStream().write(request);
            socket.getOutputStream().flush();
            byte[] response = new byte[request.length];
            new DataInputStream(socket.getInputStream()).readFully(response);
            require(Arrays.equals(response, request));
        }
    }
}
