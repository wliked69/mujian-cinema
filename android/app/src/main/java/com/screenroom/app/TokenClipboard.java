package com.screenroom.app;

import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.Build;
import android.os.PersistableBundle;

/** Write-only: the bridge never reads the user's clipboard or returns it to a page. */
final class TokenClipboard {
    private TokenClipboard() {}

    static boolean accepts(String value) {
        // lib/auth.mjs issues 32 random bytes encoded as unpadded base64url.
        return value != null && value.matches("sr_[A-Za-z0-9_-]{43}");
    }

    static boolean copy(Context context, String value) {
        if (!accepts(value)) return false;
        try {
            ClipboardManager manager = context.getSystemService(ClipboardManager.class);
            if (manager == null) return false;
            ClipData clip = ClipData.newPlainText("幕间调试令牌", value);
            PersistableBundle extras = new PersistableBundle();
            extras.putBoolean(Build.VERSION.SDK_INT >= 33
                    ? ClipDescription.EXTRA_IS_SENSITIVE : "android.content.extra.IS_SENSITIVE", true);
            clip.getDescription().setExtras(extras);
            manager.setPrimaryClip(clip);
            return true;
        } catch (RuntimeException ignored) {
            return false;
        }
    }
}
