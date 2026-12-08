import AppKit
import ApplicationServices

let SEP = "\u{01}"
let mode = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "title"

func procName(_ a: NSRunningApplication) -> String {
  return a.executableURL?.lastPathComponent ?? a.localizedName ?? ""
}

if mode == "apps" {
  for a in NSWorkspace.shared.runningApplications where a.activationPolicy == .regular {
    print(procName(a) + SEP + (a.localizedName ?? procName(a)))
  }
  exit(0)
}

guard let front = NSWorkspace.shared.frontmostApplication else { print(SEP); exit(0) }
var title = ""
let axApp = AXUIElementCreateApplication(front.processIdentifier)
AXUIElementSetMessagingTimeout(axApp, 0.5)
var win: CFTypeRef?
if AXUIElementCopyAttributeValue(axApp, kAXFocusedWindowAttribute as CFString, &win) == .success, let w = win {
  var t: CFTypeRef?
  if AXUIElementCopyAttributeValue(w as! AXUIElement, kAXTitleAttribute as CFString, &t) == .success, let s = t as? String { title = s }
}
print(procName(front) + SEP + title)
