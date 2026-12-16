package dev.sshdeck.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LockSessionTest {
    @Test fun newProcessStartsLockedWhenConfigured() {
        val session = LockSession()
        assertFalse(session.locked(false, 1000, 1000))
        assertTrue(session.locked(true, 1000, 1000))
    }

    @Test fun timeoutLatchesUntilNextAuthentication() {
        val session = LockSession()
        session.authorized()
        session.left(1000)
        assertFalse(session.locked(true, 1000, 1999))
        assertTrue(session.locked(true, 1000, 2000))
        session.entered()
        assertTrue(session.locked(true, 1000, 2001))
        session.authorized()
        assertFalse(session.locked(true, 1000, 2001))
    }

    @Test fun zeroTimeoutLocksOnLeaving() {
        val session = LockSession()
        session.authorized()
        assertFalse(session.locked(true, 0, 1000))
        session.left(1000)
        assertTrue(session.locked(true, 0, 1000))
    }
}
