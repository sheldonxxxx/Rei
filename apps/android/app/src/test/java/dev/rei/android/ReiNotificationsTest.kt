package dev.rei.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReiNotificationsTest {
    private val push = mapOf("sessionId" to "s1", "messageId" to "m1", "event" to "reply", "title" to "Research", "body" to "Done.")

    @Test
    fun contentCarriesTheTitleAndBody() {
        val content = NotificationContent.from(push)
        assertEquals("Research", content.title)
        assertEquals("Done.", content.body)
        assertFalse(content.ring)
    }

    @Test
    fun parsesRingFlagAndChecksDeviceSetting() {
        assertTrue(NotificationContent.from(push + ("ring" to "1")).ring)
        assertTrue(NotificationContent.from(push + ("ring" to "true")).ring)
        assertFalse(NotificationContent.from(push + ("ring" to "0")).ring)
        assertFalse(NotificationContent.from(push + ("ring" to "false")).ring)
        assertTrue(shouldUseRingChannel(contentRing = true, ringSettingEnabled = true))
        assertFalse(shouldUseRingChannel(contentRing = true, ringSettingEnabled = false))
        assertFalse(shouldUseRingChannel(contentRing = false, ringSettingEnabled = true))
        assertFalse(shouldUseRingChannel(contentRing = false, ringSettingEnabled = false))
    }

    @Test
    fun aBlankTitleFallsBackToTheAppNameAndAMissingBodyIsEmpty() {
        val content = NotificationContent.from(mapOf("sessionId" to "s1", "title" to "  "))
        assertEquals("Rei", content.title)
        assertEquals("", content.body)
    }

    @Test
    fun theSamePushReplacesItselfAndDifferentOnesDoNotCollide() {
        assertEquals(NotificationContent.from(push).id, NotificationContent.from(push.toMap()).id)
        assertNotEquals(NotificationContent.from(push).id, NotificationContent.from(push + ("messageId" to "m2")).id)
        assertNotEquals(NotificationContent.from(push).id, NotificationContent.from(push + ("event" to "approval")).id)
        assertNotEquals(NotificationContent.from(push).id, NotificationContent.from(push + ("sessionId" to "s2")).id)
    }

    @Test
    fun parsesRingAlertDataAndFallsBackWhenTitleIsBlank() {
        val alert = parseRingAlert(
            notificationId = 42,
            title = "  Take meds  ",
            body = "  Right now  ",
            deviceId = "dev1",
            sessionId = "s1",
            messageId = "m1",
            isTest = false,
        )
        assertEquals(42, alert.notificationId)
        assertEquals("Take meds", alert.title)
        assertEquals("Right now", alert.body)
        assertEquals("dev1", alert.deviceId)
        assertEquals("s1", alert.sessionId)
        assertEquals("m1", alert.messageId)
        assertFalse(alert.isTest)

        val fallback = parseRingAlert(
            notificationId = 99,
            title = "   ",
            body = null,
            deviceId = null,
            sessionId = null,
            messageId = null,
            isTest = true,
        )
        assertEquals("Rei", fallback.title)
        assertEquals("", fallback.body)
        assertEquals("", fallback.sessionId)
        assertTrue(fallback.isTest)
    }

    @Test
    fun aRingEndsAfterTwoMinutes() {
        assertEquals(120_000L, RingLimitMs)
        assertFalse(ringRanOut(startedAt = 5_000L, now = 65_000L))
        assertTrue(ringRanOut(startedAt = 5_000L, now = 125_000L))
        assertFalse("not ringing", ringRanOut(startedAt = 0L, now = 500_000L))
    }

    @Test
    fun aLockedPhoneShowsTheAlertsTextOnlyWhenItsSettingsAllowIt() {
        assertTrue(hidesRingText(deviceLocked = true, showsPrivateText = false))
        assertFalse(hidesRingText(deviceLocked = true, showsPrivateText = true))
        assertFalse(hidesRingText(deviceLocked = false, showsPrivateText = false))
    }
}
