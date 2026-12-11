// tack-ax: the accessibility helper behind the `app` tool. compiled on first use with swiftc.
// reads an app's AX tree as json and acts on elements by path (child indices from the app root).
// needs the Accessibility permission for the process that runs it (System Settings → Privacy &
// Security → Accessibility → the terminal tack runs in). keys and text go to one pid only.
import AppKit
import ApplicationServices
import Foundation

func out(_ obj: Any) {
  let data = try! JSONSerialization.data(withJSONObject: obj, options: [])
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ msg: String) -> Never {
  out(["error": msg])
  exit(1)
}

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
  var v: AnyObject?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}

func str(_ el: AXUIElement, _ name: String) -> String? {
  guard let v = attr(el, name) else { return nil }
  if let s = v as? String { return s.isEmpty ? nil : s }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}

func frame(_ el: AXUIElement) -> [Double]? {
  guard let p = attr(el, kAXPositionAttribute), let s = attr(el, kAXSizeAttribute) else { return nil }
  var pt = CGPoint.zero
  var sz = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &pt)
  AXValueGetValue(s as! AXValue, .cgSize, &sz)
  return [Double(pt.x), Double(pt.y), Double(sz.width), Double(sz.height)]
}

func children(_ el: AXUIElement) -> [AXUIElement] {
  (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

var budget = 4000

func node(_ el: AXUIElement, _ path: String, _ depth: Int) -> [String: Any] {
  budget -= 1
  var n: [String: Any] = ["path": path, "role": str(el, kAXRoleAttribute) ?? "AXUnknown"]
  if let v = str(el, kAXSubroleAttribute) { n["subrole"] = v }
  if let v = str(el, kAXTitleAttribute) { n["title"] = v }
  if let v = str(el, kAXDescriptionAttribute) { n["desc"] = v }
  if let v = str(el, kAXValueAttribute) { n["value"] = String(v.prefix(500)) }
  if let v = str(el, kAXIdentifierAttribute) { n["id"] = v }
  if let v = str(el, kAXHelpAttribute) { n["help"] = v }
  if let v = attr(el, kAXEnabledAttribute) as? Bool, !v { n["disabled"] = true }
  if let v = attr(el, kAXFocusedAttribute) as? Bool, v { n["focused"] = true }
  if let v = attr(el, kAXSelectedAttribute) as? Bool, v { n["selected"] = true }
  if let f = frame(el) { n["frame"] = f }
  if depth < 60 && budget > 0 {
    var kids: [[String: Any]] = []
    for (i, c) in children(el).enumerated() where budget > 0 {
      kids.append(node(c, path.isEmpty ? "\(i)" : "\(path).\(i)", depth + 1))
    }
    if !kids.isEmpty { n["children"] = kids }
  } else if budget <= 0 {
    n["truncated"] = true
  }
  return n
}

func resolve(_ pid: pid_t, _ path: String) -> AXUIElement {
  var el = AXUIElementCreateApplication(pid)
  if path.isEmpty { return el }
  for part in path.split(separator: ".") {
    guard let i = Int(part) else { fail("bad path \(path)") }
    let kids = children(el)
    guard i < kids.count else { fail("the element at \(path) is gone (the ui changed)") }
    el = kids[i]
  }
  return el
}

let keyCodes: [String: CGKeyCode] = [
  "enter": 36, "return": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
  "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
  "forwarddelete": 117,
]

func postKey(_ pid: pid_t, _ code: CGKeyCode, _ flags: CGEventFlags) {
  let src = CGEventSource(stateID: .hidSystemState)
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: down)!
    e.flags = flags
    e.postToPid(pid)
  }
}

func postText(_ pid: pid_t, _ text: String) {
  let src = CGEventSource(stateID: .hidSystemState)
  for ch in text.utf16 {
    var c = ch
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)!
      e.keyboardSetUnicodeString(stringLength: 1, unicodeString: &c)
      e.postToPid(pid)
    }
    usleep(4000)
  }
}

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { fail("usage: tack-ax trusted | tree <pid> | press <pid> <path> | setvalue <pid> <path> <text> | focus <pid> <path> | type <pid> <text> | key <pid> <name> [mods] | swipe <x1> <y1> <x2> <y2> | windows <pid>") }

if cmd == "trusted" {
  out(["trusted": AXIsProcessTrusted()])
  exit(0)
}
if cmd == "windows" {
  let pid = pid_t(args[1])!
  let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
  let mine = list.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) && ($0[kCGWindowLayer as String] as? Int) == 0 }
  out(["windows": mine.map { ["id": $0[kCGWindowNumber as String] as? Int ?? 0, "name": $0[kCGWindowName as String] as? String ?? ""] }])
  exit(0)
}
if !AXIsProcessTrusted() {
  fail("no Accessibility permission")
}
switch cmd {
case "tree":
  let pid = pid_t(args[1])!
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 3)
  let root = node(app, "", 0)
  out(["tree": root, "complete": budget > 0])
case "press":
  let el = resolve(pid_t(args[1])!, args[2])
  let r = AXUIElementPerformAction(el, kAXPressAction as CFString)
  if r != .success {
    // some controls only take a confirm, or a click-like "pick"
    let r2 = AXUIElementPerformAction(el, kAXConfirmAction as CFString)
    if r2 != .success { fail("the element doesn't respond to press (AXError \(r.rawValue))") }
  }
  out(["ok": true])
case "focus":
  let el = resolve(pid_t(args[1])!, args[2])
  AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  out(["ok": true])
case "setvalue":
  let el = resolve(pid_t(args[1])!, args[2])
  AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  let r = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, args[3] as CFString)
  let now = str(el, kAXValueAttribute) ?? ""
  out(["ok": r == .success && now == args[3], "value": now])
case "type":
  postText(pid_t(args[1])!, args[2])
  out(["ok": true])
case "key":
  let name = args[2].lowercased()
  var flags: CGEventFlags = []
  for m in (args.count > 3 ? args[3] : "").split(separator: "+") {
    switch m {
    case "cmd", "command", "meta": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "option": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: break
    }
  }
  guard let code = keyCodes[name] else { fail("unknown key \(name)") }
  postKey(pid_t(args[1])!, code, flags)
  out(["ok": true])
case "swipe":
  let p = args.dropFirst().compactMap { Double($0) }
  guard p.count == 4 else { fail("swipe needs x1 y1 x2 y2") }
  let src = CGEventSource(stateID: .hidSystemState)
  let a = CGPoint(x: p[0], y: p[1]), b = CGPoint(x: p[2], y: p[3])
  CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left)!.post(tap: .cghidEventTap)
  for i in 1...12 {
    let t = Double(i) / 12
    let q = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDragged, mouseCursorPosition: q, mouseButton: .left)!.post(tap: .cghidEventTap)
    usleep(16000)
  }
  CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left)!.post(tap: .cghidEventTap)
  out(["ok": true])
default:
  fail("unknown command \(cmd)")
}
