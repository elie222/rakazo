package com.autobots.pdfview

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** A PDF drawn with the system PdfRenderer; Android's WebView cannot show one. */
class AutobotsPdfViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AutobotsPdfView")

    View(AutobotsPdfView::class) {
      Events("onLoadError")
      Prop("uri") { view: AutobotsPdfView, uri: String -> view.load(uri) }
      OnViewDestroys { view: AutobotsPdfView -> view.release() }
    }
  }
}
