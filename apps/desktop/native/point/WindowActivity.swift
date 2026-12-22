// Input monitoring needs only window identity. Once interrupted, only a new
// observation can start another action.
struct WindowActivity {
  let pid: Int32
  let window: UInt32
  private(set) var interrupted = false

  mutating func keyboard(active: Bool, focusedTarget: Bool?) {
    if active && focusedTarget != false { interrupted = true }
  }

  mutating func pointer(owner: Int32?, number: UInt32?, floating: Bool) {
    if owner == nil || (owner == pid && (number == window || floating || number == nil)) {
      interrupted = true
    }
  }

  func canShowPointer(owner: Int32, number: UInt32, covered: Bool) -> Bool {
    !interrupted && owner == pid && number == window && !covered
  }
}
