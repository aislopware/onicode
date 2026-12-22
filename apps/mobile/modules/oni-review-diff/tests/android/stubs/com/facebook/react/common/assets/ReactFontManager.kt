package com.facebook.react.common.assets

import android.content.res.AssetManager
import android.graphics.Typeface

class ReactFontManager private constructor() {
  // Matches React Native's signature; the stub has no assets to read.
  @Suppress("UnusedParameter")
  fun getTypeface(fontFamilyName: String, style: Int, assetManager: AssetManager?): Typeface =
    Typeface.create(fontFamilyName, style)

  companion object {
    private val instance = ReactFontManager()

    @JvmStatic fun getInstance(): ReactFontManager = instance
  }
}
