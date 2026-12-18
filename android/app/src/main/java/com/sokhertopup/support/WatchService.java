package com.sokhertopup.support;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.net.wifi.WifiManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Stays running in the background and keeps one long request open to the bot server.
 * The moment a customer writes (or a report comes), the server answers and we show a notification.
 * No Google/Firebase needed.
 */
public class WatchService extends Service {
    static final String CH_MSG = "msgs";
    static final String CH_REPORT = "reports";
    static final String CH_SERVICE = "service";
    private static final int ONGOING_ID = 1;

    private volatile boolean running = false;
    private Thread worker;
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;

    static void start(Context c) {
        if (!Prefs.ready(c)) return;
        Intent i = new Intent(c, WatchService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
        } catch (Exception ignored) { }
    }

    static void channels(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel msg = new NotificationChannel(CH_MSG, "কাস্টমারের মেসেজ", NotificationManager.IMPORTANCE_HIGH);
        msg.setDescription("কাস্টমার WhatsApp-এ মেসেজ দিলে");
        msg.enableVibration(true);
        msg.enableLights(true);
        msg.setLightColor(Color.GREEN);
        NotificationChannel rep = new NotificationChannel(CH_REPORT, "নতুন সমস্যা / রিপোর্ট", NotificationManager.IMPORTANCE_HIGH);
        rep.enableVibration(true);
        NotificationChannel svc = new NotificationChannel(CH_SERVICE, "অ্যাপ চালু আছে", NotificationManager.IMPORTANCE_MIN);
        svc.setShowBadge(false);
        nm.createNotificationChannel(msg);
        nm.createNotificationChannel(rep);
        nm.createNotificationChannel(svc);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        channels(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification ongoing = builder(CH_SERVICE)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle("🟢 Sokher সাপোর্ট চালু")
                .setContentText("কাস্টমার মেসেজ দিলে সাথে সাথে জানাবে")
                .setOngoing(true)
                .setContentIntent(open(this, "/admin", 0))
                .build();
        try {
            // remoteMessaging (Android 14+) has no daily time limit, unlike dataSync
            if (Build.VERSION.SDK_INT >= 34) startForeground(ONGOING_ID, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
            else if (Build.VERSION.SDK_INT >= 29) startForeground(ONGOING_ID, ongoing, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else startForeground(ONGOING_ID, ongoing);
        } catch (Exception e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // keep the CPU and Wi-Fi awake so a message is shown the second it arrives (no sleep delay)
        try {
            if (wake == null) {
                wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "sokher:watch");
                wake.setReferenceCounted(false);
                wake.acquire();
            }
            if (wifi == null) {
                wifi = ((WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE)).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "sokher:wifi");
                wifi.setReferenceCounted(false);
                wifi.acquire();
            }
        } catch (Exception ignored) { }
        if (!running) {
            running = true;
            worker = new Thread(this::loop, "sokher-watch");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        try { if (wake != null && wake.isHeld()) wake.release(); } catch (Exception ignored) { }
        try { if (wifi != null && wifi.isHeld()) wifi.release(); } catch (Exception ignored) { }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void loop() {
        long since = Prefs.since(this);
        if (since <= 0 || Math.abs(System.currentTimeMillis() - since) > 6 * 3600_000L) since = 0;
        int fails = 0;
        while (running) {
            if (!Prefs.ready(this)) { sleep(10_000); continue; }
            SmsReceiver.flush(this); // SMS that could not be sent earlier (no internet then)
            HttpURLConnection con = null;
            try {
                URL u = new URL(Prefs.url(this, "/admin/api/events") + "&since=" + since);
                con = (HttpURLConnection) u.openConnection();
                con.setConnectTimeout(15_000);
                con.setReadTimeout(40_000);
                con.setRequestProperty("User-Agent", "SokherApp/" + BuildConfig.VERSION_CODE);
                con.setUseCaches(false);
                int code = con.getResponseCode();
                if (code != 200) throw new Exception("HTTP " + code);
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(con.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) sb.append(line);
                }
                JSONObject j = new JSONObject(sb.toString());
                JSONArray ev = j.optJSONArray("events");
                if (ev != null) for (int i = 0; i < ev.length(); i++) show(ev.getJSONObject(i));
                since = j.optLong("now", since);
                Prefs.since(this, since);
                fails = 0;
            } catch (Exception e) {
                fails++;
                // server waking up / no internet → wait a little, longer after many failures
                sleep(fails <= 2 ? 1_000 : Math.min(30_000, 3_000L * fails));
            } finally {
                if (con != null) con.disconnect();
            }
        }
    }

    private void show(JSONObject e) {
        String type = e.optString("type");
        String title, text, path, channel;
        int id;
        if ("report".equals(type)) {
            title = "🆘 নতুন সমস্যা #" + e.optString("no") + " · " + e.optString("name");
            text = e.optString("text");
            path = e.optString("path", "/admin/reports");
            channel = CH_REPORT;
            id = 100000 + (e.optString("ref").hashCode() & 0xffff);
        } else {
            int unread = e.optInt("unread", 1);
            title = "💬 " + e.optString("name") + (unread > 1 ? " (" + unread + "টি নতুন)" : "");
            text = e.optString("text");
            path = e.optString("path", "/admin");
            channel = CH_MSG;
            id = 200000 + (e.optString("wa").hashCode() & 0xffff); // one notification per customer, updated
        }
        Notification n = builder(channel)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setColor(Color.rgb(11, 110, 79))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setContentIntent(open(this, path, id))
                .setDefaults(Notification.DEFAULT_ALL)
                .setPriority(Notification.PRIORITY_HIGH)
                .build();
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.notify(id, n);
    }

    private Notification.Builder builder(String ch) {
        return Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, ch) : new Notification.Builder(this);
    }

    static PendingIntent open(Context c, String path, int req) {
        Intent i = new Intent(c, MainActivity.class);
        i.putExtra("path", path);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException ignored) { }
    }
}
