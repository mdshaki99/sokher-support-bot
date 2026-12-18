package com.sokhertopup.support;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Telephony;
import android.telephony.SmsMessage;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * bKash / Nagad / Rocket SMS on this phone → the bot (one Telegram place for all phones).
 * Only payment SMS are sent; personal SMS never leave the phone. Read only — no money can move.
 */
public class SmsReceiver extends BroadcastReceiver {
    private static final Pattern FROM = Pattern.compile("(?i)bkash|nagad|16216|rocket|dbbl|16247|16167");
    private static final Pattern BODY = Pattern.compile("(?i)TrxID|TxnID|TxnId");

    @Override
    public void onReceive(Context c, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction()) || !Prefs.ready(c)) return;
        SmsMessage[] parts = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        if (parts == null || parts.length == 0) return;
        // one SMS can arrive in several parts — join them per sender
        Map<String, StringBuilder> bySender = new LinkedHashMap<>();
        long at = System.currentTimeMillis();
        for (SmsMessage m : parts) {
            String from = m.getDisplayOriginatingAddress();
            if (from == null) from = "";
            StringBuilder sb = bySender.get(from);
            if (sb == null) { sb = new StringBuilder(); bySender.put(from, sb); }
            sb.append(m.getDisplayMessageBody());
            at = m.getTimestampMillis();
        }
        int sim = intent.getIntExtra("android.telephony.extra.SLOT_INDEX", intent.getIntExtra("slot", -1));
        final PendingResult pr = goAsync();
        final long when = at;
        final int slot = sim;
        new Thread(() -> {
            try {
                for (Map.Entry<String, StringBuilder> e : bySender.entrySet()) {
                    String body = e.getValue().toString();
                    if (!FROM.matcher(e.getKey()).find() && !BODY.matcher(body).find()) continue;
                    JSONObject j = new JSONObject();
                    j.put("from", e.getKey());
                    j.put("body", body);
                    j.put("at", when);
                    j.put("device", Build.MANUFACTURER + " " + Build.MODEL);
                    if (slot >= 0) j.put("sim", String.valueOf(slot + 1));
                    if (!post(c, j)) queue(c, j);
                }
                flush(c);
            } catch (Exception ignored) {
            } finally { pr.finish(); }
        }).start();
    }

    static boolean post(Context c, JSONObject j) {
        try {
            HttpURLConnection h = (HttpURLConnection) new URL(Prefs.url(c, "/admin/api/sms")).openConnection();
            h.setRequestMethod("POST");
            h.setConnectTimeout(15000);
            h.setReadTimeout(20000);
            h.setDoOutput(true);
            h.setRequestProperty("Content-Type", "application/json");
            try (OutputStream o = h.getOutputStream()) { o.write(j.toString().getBytes(StandardCharsets.UTF_8)); }
            int code = h.getResponseCode();
            h.disconnect();
            return code >= 200 && code < 300;
        } catch (Exception e) { return false; }
    }

    // no internet right now → keep it and send later
    static synchronized void queue(Context c, JSONObject j) {
        try {
            JSONArray a = new JSONArray(Prefs.sp(c).getString("smsq", "[]"));
            a.put(j);
            while (a.length() > 200) a.remove(0);
            Prefs.sp(c).edit().putString("smsq", a.toString()).apply();
        } catch (Exception ignored) { }
    }

    static synchronized void flush(Context c) {
        try {
            JSONArray a = new JSONArray(Prefs.sp(c).getString("smsq", "[]"));
            if (a.length() == 0) return;
            JSONArray left = new JSONArray();
            for (int i = 0; i < a.length(); i++) if (!post(c, a.getJSONObject(i))) left.put(a.getJSONObject(i));
            Prefs.sp(c).edit().putString("smsq", left.toString()).apply();
        } catch (Exception ignored) { }
    }
}
