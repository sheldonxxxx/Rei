package dev.rei.android

import android.app.Application
import android.content.res.Configuration
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.widgets.WidgetUpdater

class ReiApplication : Application() {
    val container: AppContainer by lazy { AppContainer(this) }
    private var lastNightMode: Int = Configuration.UI_MODE_NIGHT_UNDEFINED

    override fun onCreate() {
        super.onCreate()
        lastNightMode = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        ReiNotifications.ensureChannel(this)
        ReiFirebase.initialize(this)
        container.start()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val nightMode = newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK
        if (nightMode != lastNightMode) {
            lastNightMode = nightMode
            WidgetUpdater.refreshSpacesAsync(this)
        }
    }
}
