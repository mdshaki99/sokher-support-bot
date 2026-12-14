package com.sokhertopup.support;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

/** Saved dashboard link: https://host/admin?key=XXXX → base + key */
final class Prefs {
    private Prefs() {}

    static SharedPreferences sp(Context c) {
        return c.getSharedPreferences("sokher", Context.MODE_PRIVATE);
    }

    static String base(Context c) { return sp(c).getString("base", ""); }
    static String key(Context c) { return sp(c).getString("key", ""); }
    static boolean ready(Context c) { return !base(c).isEmpty() && !key(c).isEmpty(); }

    /** Accepts the dashboard link copied from Telegram. Returns an error text or null. */
    static String saveLink(Context c, String raw) {
        if (raw == null) return "লিংক দিন";
        String s = raw.trim();
        int i = s.indexOf("http");
        if (i > 0) s = s.substring(i);
        int sp = s.indexOf(' ');
        if (sp > 0) s = s.substring(0, sp);
        Uri u;
        try { u = Uri.parse(s); } catch (Exception e) { return "লিংকটা ঠিক না"; }
        String key = u.getQueryParameter("key");
        if (u.getScheme() == null || u.getHost() == null || key == null || key.isEmpty()) {
            return "টেলিগ্রামের \"📊 ড্যাশবোর্ড\" লিংকটা পুরোটা কপি করে দিন (শেষে ?key=… থাকতে হবে)";
        }
        String base = u.getScheme() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "");
        sp(c).edit().putString("base", base).putString("key", key).apply();
        return null;
    }

    /** base + path + key, e.g. /admin/c/880… → https://host/admin/c/880…?key=… */
    static String url(Context c, String path) {
        if (path == null || path.isEmpty()) path = "/admin";
        String sep = path.contains("?") ? "&" : "?";
        return base(c) + path + sep + "key=" + Uri.encode(key(c));
    }

    static long since(Context c) { return sp(c).getLong("since", 0); }
    static void since(Context c, long v) { sp(c).edit().putLong("since", v).apply(); }
}
