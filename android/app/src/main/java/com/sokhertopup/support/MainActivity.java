package com.sokhertopup.support;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.os.Environment;
import android.widget.Toast;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * The app is a window onto the bot's dashboard: every screen and button comes from the server,
 * so any change I make on the server shows up here instantly — no app update needed.
 */
public class MainActivity extends Activity {
    private static final int GREEN = Color.rgb(11, 110, 79);
    private WebView web;
    private ProgressBar bar;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        WatchService.channels(this);
        if (!Prefs.ready(this)) showSetup(null);
        else openApp(getIntent());
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        if (web != null && Prefs.ready(this)) {
            String link = linkOf(i);
            String path = i.getStringExtra("path");
            if (link != null && saveFv(link)) return;
            if (link != null) web.loadUrl(link);
            else if (path != null) web.loadUrl(Prefs.url(this, path));
        } else if (Prefs.ready(this)) openApp(i);
    }

    // ---------- first run: paste the dashboard link ----------
    private void showSetup(String error) {
        int pad = dp(20);
        ScrollView sv = new ScrollView(this);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(pad, dp(48), pad, pad);
        sv.addView(box);

        TextView title = new TextView(this);
        title.setText("📊 Sokher সাপোর্ট");
        title.setTextSize(26);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(GREEN);
        box.addView(title);

        TextView help = new TextView(this);
        help.setText("\nটেলিগ্রামে বটের মেনু থেকে \"📊 ড্যাশবোর্ড\" লিংকটা কপি করে নিচে পেস্ট করুন।\n\nএকবারই লাগবে — এরপর অ্যাপ খুললেই ড্যাশবোর্ড আসবে, আর কাস্টমার মেসেজ দিলে নোটিফিকেশন আসবে।\n");
        help.setTextSize(16);
        help.setTextColor(Color.rgb(59, 74, 84));
        box.addView(help);

        EditText in = new EditText(this);
        in.setHint("https://…/admin?key=…");
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        in.setSingleLine(false);
        in.setMinLines(2);
        String clip = clipboard();
        if (clip != null && clip.contains("key=")) in.setText(clip);
        box.addView(in, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        if (error != null) {
            TextView err = new TextView(this);
            err.setText("⚠️ " + error);
            err.setTextColor(Color.rgb(180, 35, 24));
            err.setPadding(0, dp(8), 0, 0);
            box.addView(err);
        }

        Button go = new Button(this);
        go.setText("✅ চালু করুন");
        go.setTextColor(Color.WHITE);
        go.setBackgroundColor(GREEN);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(52));
        lp.topMargin = dp(16);
        box.addView(go, lp);
        go.setOnClickListener(v -> {
            String e = Prefs.saveLink(this, in.getText().toString());
            if (e != null) { showSetup(e); return; }
            Prefs.since(this, System.currentTimeMillis());
            openApp(getIntent());
        });
        web = null;
        setContentView(sv);
    }

    private String clipboard() {
        try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            ClipData d = cm.getPrimaryClip();
            if (d != null && d.getItemCount() > 0) return String.valueOf(d.getItemAt(0).coerceToText(this));
        } catch (Exception ignored) { }
        return null;
    }

    // ---------- the dashboard ----------
    /** a dashboard link tapped in Telegram (only our own dashboard) → that page, with our key */
    private String linkOf(Intent i) {
        if (i == null || i.getData() == null) return null;
        Uri d = i.getData();
        if (!"https".equals(d.getScheme()) || d.getPath() == null || !d.getPath().startsWith("/admin")) return null;
        Uri b = Uri.parse(Prefs.base(this));
        if (b.getHost() == null || !b.getHost().equalsIgnoreCase(d.getHost())) return null;
        String q = d.getQuery();
        return q != null && q.contains("key=") ? d.toString() : Prefs.url(this, d.getPath());
    }

    /** 📥 a "My FV-তে সেভ" link from Telegram → the video goes straight into Movies/My FV (not Telegram's folder) */
    private boolean saveFv(String link) {
        Uri u = Uri.parse(link);
        if (u.getPath() == null || !u.getPath().startsWith("/admin/fv/")) return false;
        String name = u.getQueryParameter("n");
        if (name == null || name.trim().isEmpty()) name = "video_" + System.currentTimeMillis() + ".mp4";
        name = name.replaceAll("[\\\\/:*?\"<>|]+", " ").trim();
        if (!name.toLowerCase().endsWith(".mp4")) name = name + ".mp4";
        try {
            DownloadManager.Request r = new DownloadManager.Request(u);
            r.setTitle(name);
            r.setDescription("My FV");
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_MOVIES, "My FV/" + name);
            r.setMimeType("video/mp4");
            ((DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE)).enqueue(r);
            Toast.makeText(this, "📥 My FV ফোল্ডারে নামছে: " + name, Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "সেভ হয়নি: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
        return true;
    }

    private void openApp(Intent intent) {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        bar.setVisibility(View.GONE);
        root.addView(bar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3)));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " SokherApp/" + BuildConfig.VERSION_CODE);
        CookieManager.getInstance().setAcceptCookie(true);
        final String host = Uri.parse(Prefs.base(this)).getHost();
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (host != null && host.equals(u.getHost())) return false; // our dashboard → stay in the app
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true; // WhatsApp, panel, Telegram… → their own apps
            }

            @Override
            public void onPageFinished(WebView v, String url) {
                bar.setVisibility(View.GONE);
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView v, int p) {
                bar.setVisibility(p < 100 ? View.VISIBLE : View.GONE);
                bar.setProgress(p);
            }

            // 📎 photo / video / audio picker for sending to customers
            @Override
            public boolean onShowFileChooser(WebView v, android.webkit.ValueCallback<android.net.Uri[]> cb, FileChooserParams params) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                try {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*", "audio/*"});
                    startActivityForResult(Intent.createChooser(i, "ফাইল বেছে নিন"), 41);
                } catch (Exception e) { fileCb = null; return false; }
                return true;
            }

            // 🎤 voice recording in the chat page
            @Override
            public void onPermissionRequest(final android.webkit.PermissionRequest req) {
                runOnUiThread(() -> {
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        req.grant(req.getResources());
                    } else {
                        pendingMic = req;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 42);
                    }
                });
            }
        });
        root.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        setContentView(root);

        String link = linkOf(intent);
        String path = intent != null ? intent.getStringExtra("path") : null;
        if (link != null && saveFv(link)) link = null;
        web.loadUrl(link != null ? link : Prefs.url(this, path != null ? path : "/admin"));

        askNotificationPermission();
        WatchService.start(this);
        new Handler(Looper.getMainLooper()).postDelayed(this::askBattery, 2500);
        checkUpdate();
    }

    private android.webkit.ValueCallback<android.net.Uri[]> fileCb;
    private android.webkit.PermissionRequest pendingMic;

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == 41 && fileCb != null) {
            android.net.Uri[] out = null;
            if (res == RESULT_OK && data != null && data.getData() != null) out = new android.net.Uri[]{data.getData()};
            fileCb.onReceiveValue(out);
            fileCb = null;
        }
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] results) {
        super.onRequestPermissionsResult(req, perms, results);
        if (req == 42 && pendingMic != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) pendingMic.grant(pendingMic.getResources());
            else pendingMic.deny();
            pendingMic = null;
        }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    private void askNotificationPermission() {
        java.util.List<String> need = new java.util.ArrayList<>();
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.POST_NOTIFICATIONS);
        // 📲 bKash / Nagad / Rocket SMS → the bot (only payment SMS are sent)
        if (Build.VERSION.SDK_INT >= 23 && checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) need.add(Manifest.permission.RECEIVE_SMS);
        if (!need.isEmpty() && Build.VERSION.SDK_INT >= 23) requestPermissions(need.toArray(new String[0]), 7);
    }

    /** Phones like Infinix/Xiaomi kill background apps — ask once to let us run */
    private void askBattery() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm.isIgnoringBatteryOptimizations(getPackageName())) return;
            if (Prefs.sp(this).getBoolean("askedBattery", false)) return;
            Prefs.sp(this).edit().putBoolean("askedBattery", true).apply();
            new AlertDialog.Builder(this)
                    .setTitle("🔔 নোটিফিকেশন যেন মিস না হয়")
                    .setMessage("ফোন যাতে অ্যাপটা বন্ধ না করে দেয়, পরের পেজে \"Allow\" দিন।")
                    .setPositiveButton("ঠিক আছে", (d, w) -> {
                        try {
                            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                            i.setData(Uri.parse("package:" + getPackageName()));
                            startActivity(i);
                        } catch (Exception ignored) { }
                    })
                    .setNegativeButton("পরে", null)
                    .show();
        } catch (Exception ignored) { }
    }

    /** The screens update by themselves. Only if the app shell itself changes, offer the new version. */
    private void checkUpdate() {
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(Prefs.url(this, "/admin/api/app-version")).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(20000);
                if (c.getResponseCode() == 403) { runOnUiThread(() -> showSetup("লিংকের চাবি বদলেছে — নতুন ড্যাশবোর্ড লিংক দিন")); return; }
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8))) {
                    String l; while ((l = r.readLine()) != null) sb.append(l);
                }
                JSONObject j = new JSONObject(sb.toString());
                int v = j.optInt("version", 0);
                String url = j.optString("url", "");
                if (v > BuildConfig.VERSION_CODE && !url.isEmpty()) {
                    runOnUiThread(() -> new AlertDialog.Builder(this)
                            .setTitle("⬆️ নতুন আপডেট আছে")
                            .setMessage("অ্যাপের নতুন ভার্সন এসেছে। ডাউনলোড করে Install চাপুন — আপনার সব সেটিং থেকে যাবে।")
                            .setPositiveButton("আপডেট করুন", (d, w) -> {
                                try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) { }
                            })
                            .setNegativeButton("পরে", null)
                            .show());
                }
            } catch (Exception ignored) { }
        }).start();
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
