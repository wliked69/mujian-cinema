package com.screenroom.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class TokenClipboardTest {
    @Test public void acceptsOnlyIssuedTokenShape() {
        String sample = "sr_" + "A".repeat(41) + "_-";
        assertTrue(TokenClipboard.accepts(sample));
        assertFalse(TokenClipboard.accepts("plain text"));
        assertFalse(TokenClipboard.accepts(null));
        assertFalse(TokenClipboard.accepts(sample + "\n"));
        assertFalse(TokenClipboard.accepts(sample + "X"));
        assertFalse(TokenClipboard.accepts(sample.substring(0, 45)));
        assertFalse(TokenClipboard.accepts(sample.replace('-', '/')));
    }
}
