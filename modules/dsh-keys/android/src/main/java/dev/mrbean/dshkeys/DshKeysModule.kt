package dev.mrbean.dshkeys

import android.content.Context
import android.hardware.input.InputManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.InputDevice
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.webkit.WebView
import android.widget.EditText
import com.facebook.react.bridge.ReactContext
import com.facebook.react.interfaces.ExtraWindowEventListener
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Shortcuts from a physical (Bluetooth/USB) keyboard.
 *
 * Text fields consume keys before React Native or Activity.onKeyDown see them, so keys are read at the
 * window. Whether to take a key must be decided at once, so JS registers the combinations it wants and when:
 *   always - also while typing;  empty - not typing, or the focused field is empty;  idle - not typing.
 * On-screen keyboards, modal windows (sheets, dialogs) and web views (the terminal) are left alone.
 */
class DshKeysModule : Module() {
  private val main = Handler(Looper.getMainLooper())
  @Volatile private var claims: Map<String, String> = emptyMap()
  private val held = HashSet<Int>()
  private var hooked: Window? = null
  private var connected = false

  private val inputManager get() = appContext.reactContext?.getSystemService(Context.INPUT_SERVICE) as? InputManager
  private val devices = object : InputManager.InputDeviceListener {
    override fun onInputDeviceAdded(id: Int) = refresh()
    override fun onInputDeviceRemoved(id: Int) = refresh()
    override fun onInputDeviceChanged(id: Int) = refresh()
  }
  private val focusListener = ViewTreeObserver.OnGlobalFocusChangeListener { _, now -> if (now == null) main.post { holdFocus() } }

  /**
   * Popups (React Native modals) are separate windows. Android's Dialog closes itself when Escape goes down,
   * without telling JS, which then still believes the popup is open and can never show it again. Swallow the
   * press; React Native's own listener asks JS to close the popup on release.
   */
  private val popups = object : ExtraWindowEventListener {
    override fun onExtraWindowCreate(window: Window) {
      val callback = window.callback ?: return
      window.callback = KeyCallback(callback) { it.keyCode == KeyEvent.KEYCODE_ESCAPE && it.action == KeyEvent.ACTION_DOWN }
    }
    override fun onExtraWindowDestroy(window: Window) = Unit
  }

  override fun definition() = ModuleDefinition {
    Name("DshKeys")
    Events("key", "keyboard")
    Function("setKeys") { keys: Map<String, String> -> claims = keys }
    Function("isConnected") { hasKeyboard() }
    OnCreate { (appContext.reactContext as? ReactContext)?.addExtraWindowEventListener(popups); inputManager?.registerInputDeviceListener(devices, main); main.post { attach(); refresh() } }
    OnActivityEntersForeground { main.post { attach(); refresh() } }
    OnDestroy { (appContext.reactContext as? ReactContext)?.removeExtraWindowEventListener(popups); inputManager?.unregisterInputDeviceListener(devices) }
  }

  private fun hasKeyboard() = InputDevice.getDeviceIds().any { id ->
    val d = InputDevice.getDevice(id)
    d != null && !d.isVirtual && d.keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC && (d.sources and InputDevice.SOURCE_KEYBOARD) == InputDevice.SOURCE_KEYBOARD
  }

  private fun refresh() {
    val now = hasKeyboard()
    if (now != connected) { connected = now; sendEvent("keyboard", mapOf("connected" to now)) }
    content()?.let { it.isFocusableInTouchMode = now; if (!now) it.isFocusable = false }
    holdFocus()
  }

  private fun content(): ViewGroup? = appContext.currentActivity?.findViewById(android.R.id.content)

  /**
   * With nothing focused, Android spends the first arrow/Enter after a touch on focusing some button. While a
   * keyboard is connected the content view holds the focus instead, so that first key reaches the app.
   */
  private fun holdFocus() {
    val view = content() ?: return
    if (!connected || appContext.currentActivity?.window?.currentFocus != null) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) view.defaultFocusHighlightEnabled = false
    view.descendantFocusability = ViewGroup.FOCUS_BEFORE_DESCENDANTS
    view.requestFocus()
  }

  private fun attach() {
    val window = appContext.currentActivity?.window ?: return
    val callback = window.callback ?: return
    if (hooked === window) return
    hooked = window
    window.callback = KeyCallback(callback) { onKey(window, it) }
    window.decorView.viewTreeObserver.addOnGlobalFocusChangeListener(focusListener)
  }

  private fun onKey(window: Window, event: KeyEvent): Boolean {
    if (event.action == KeyEvent.ACTION_UP) return held.remove(event.keyCode)
    if (event.action != KeyEvent.ACTION_DOWN || event.device?.isVirtual != false) return false
    val name = combo(event) ?: return false
    val rule = claims[name] ?: return false
    val focus: View? = window.currentFocus
    if (focus is WebView) return false
    val field = focus as? EditText
    val state = if (field == null) "idle" else if (field.text.isNullOrEmpty()) "empty" else "typing"
    if (!(rule == "always" || state == "idle" || (rule == "empty" && state == "empty"))) return false
    // A button reached with Tab keeps Enter.
    if (field == null && name == "enter" && focus != null && focus !== content() && focus.isClickable) return false
    if (field == null) content()?.takeIf { it !== focus && connected }?.requestFocus()
    held.add(event.keyCode)
    sendEvent("key", mapOf("combo" to name, "state" to state, "repeat" to (event.repeatCount > 0)))
    return true
  }

  private fun combo(e: KeyEvent): String? {
    if (e.isMetaPressed) return null
    if (!e.isCtrlPressed && !e.isAltPressed && e.unicodeChar == '?'.code) return "?"
    val key = when (e.keyCode) {
      KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "enter"
      KeyEvent.KEYCODE_ESCAPE -> "escape"
      KeyEvent.KEYCODE_DPAD_UP -> "up"
      KeyEvent.KEYCODE_DPAD_DOWN -> "down"
      KeyEvent.KEYCODE_DPAD_LEFT -> "left"
      KeyEvent.KEYCODE_DPAD_RIGHT -> "right"
      KeyEvent.KEYCODE_PAGE_UP -> "pageup"
      KeyEvent.KEYCODE_PAGE_DOWN -> "pagedown"
      KeyEvent.KEYCODE_MOVE_HOME -> "home"
      KeyEvent.KEYCODE_MOVE_END -> "end"
      KeyEvent.KEYCODE_SLASH -> "/"
      in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> ('a' + (e.keyCode - KeyEvent.KEYCODE_A)).toString()
      else -> return null
    }
    return (if (e.isCtrlPressed) "ctrl+" else "") + (if (e.isAltPressed) "alt+" else "") + (if (e.isShiftPressed) "shift+" else "") + key
  }
}

/** Sees keys before the view tree. Kotlin's `by` skips Java default methods, so those are forwarded by hand. */
private class KeyCallback(private val inner: Window.Callback, private val onKey: (KeyEvent) -> Boolean) : Window.Callback by inner {
  override fun dispatchKeyEvent(event: KeyEvent): Boolean = onKey(event) || inner.dispatchKeyEvent(event)
  override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>?, menu: Menu?, deviceId: Int) = inner.onProvideKeyboardShortcuts(data, menu, deviceId)
  override fun onPointerCaptureChanged(hasCapture: Boolean) = inner.onPointerCaptureChanged(hasCapture)
}
