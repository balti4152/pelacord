package com.pelacord.mobile

import android.app.Application

class PelaApp : Application() {
    lateinit var pela: Pela
        private set

    override fun onCreate() {
        super.onCreate()
        pela = Pela(this)
        pela.start()
    }
}
