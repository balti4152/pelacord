package com.pelacord.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val pela = (application as PelaApp).pela
        setContent { PelaTheme { PelaRoot(pela) } }
    }

    override fun onResume() {
        super.onResume()
        (application as PelaApp).pela.onForeground()
    }
}
