// Native shell for the panel: a plain WKWebView in a titled NSWindow, no
// tabs, no address bar. Running as this app's own compiled executable
// (rather than opening a window inside Chrome) is what gives it a real
// Dock tile with this app's own icon and name, instead of showing up as
// whatever browser happens to host the page.
import Cocoa
// WebKit's delegate callbacks predate Swift concurrency annotations.
@preconcurrency import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
	var window: NSWindow!
	var webView: WKWebView!
	var panelURL: URL!

	func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.mainMenu = buildMainMenu()

		guard let url = startServer() else {
			fail("personalui: the server did not start. Check \(NSTemporaryDirectory())personalui-server.log.")
			return
		}
		panelURL = url

		let width: CGFloat = 1180
		let height: CGFloat = 860
		let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: width, height: height)
		let rect = NSRect(
			x: screen.midX - width / 2,
			y: screen.midY - height / 2,
			width: width,
			height: height
		)

		window = NSWindow(
			contentRect: rect,
			styleMask: [.titled, .closable, .miniaturizable, .resizable],
			backing: .buffered,
			defer: false
		)
		window.title = "personalui"
		window.minSize = NSSize(width: 720, height: 480)
		// Remembers size and position across launches; falls back to the centered rect.
		window.setFrameAutosaveName("personalui.main")

		webView = WKWebView(frame: NSRect(origin: .zero, size: rect.size))
		webView.autoresizingMask = [.width, .height]
		webView.navigationDelegate = self
		webView.uiDelegate = self
		webView.load(URLRequest(url: url))
		window.contentView = webView

		window.makeKeyAndOrderFront(nil)
		NSApp.activate(ignoringOtherApps: true)
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
		true
	}

	// MARK: links

	/// The panel itself stays in this window; anything else (a project's
	/// localhost port, docs) opens in the default browser.
	func webView(
		_ webView: WKWebView,
		decidePolicyFor navigationAction: WKNavigationAction,
		decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
	) {
		guard let url = navigationAction.request.url, !isPanel(url) else {
			decisionHandler(.allow)
			return
		}
		NSWorkspace.shared.open(url)
		decisionHandler(.cancel)
	}

	/// `target="_blank"` links ask for a new web view; hand them to the browser instead.
	func webView(
		_ webView: WKWebView,
		createWebViewWith configuration: WKWebViewConfiguration,
		for navigationAction: WKNavigationAction,
		windowFeatures: WKWindowFeatures
	) -> WKWebView? {
		if let url = navigationAction.request.url {
			NSWorkspace.shared.open(url)
		}
		return nil
	}

	private func isPanel(_ url: URL) -> Bool {
		url.host == panelURL.host && url.port == panelURL.port
	}

	/// A load that fails (server restarting, not up yet) retries instead of
	/// leaving a blank window.
	func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
		DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
			guard let self else { return }
			_ = self.startServer()
			self.webView.load(URLRequest(url: self.panelURL))
		}
	}

	@objc func reloadPanel(_ sender: Any?) {
		if webView.url == nil {
			webView.load(URLRequest(url: panelURL))
		} else {
			webView.reload()
		}
	}

	// MARK: menu

	/// Without a main menu, Cmd+Q, Cmd+W and the Edit shortcuts (copy, paste,
	/// undo in the AGENTS.md editor) do nothing in an AppKit app.
	private func buildMainMenu() -> NSMenu {
		let main = NSMenu()

		let appMenu = NSMenu()
		appMenu.addItem(withTitle: "Hide personalui", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
		appMenu.addItem(.separator())
		appMenu.addItem(withTitle: "Quit personalui", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
		addSubmenu(appMenu, titled: "personalui", to: main)

		let editMenu = NSMenu(title: "Edit")
		editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
		let redo = editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
		redo.keyEquivalentModifierMask = [.command, .shift]
		editMenu.addItem(.separator())
		editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
		editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
		editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
		editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
		addSubmenu(editMenu, titled: "Edit", to: main)

		let viewMenu = NSMenu(title: "View")
		viewMenu.addItem(withTitle: "Reload", action: #selector(reloadPanel(_:)), keyEquivalent: "r")
		addSubmenu(viewMenu, titled: "View", to: main)

		let windowMenu = NSMenu(title: "Window")
		windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
		windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
		addSubmenu(windowMenu, titled: "Window", to: main)
		NSApp.windowsMenu = windowMenu

		return main
	}

	private func addSubmenu(_ submenu: NSMenu, titled title: String, to main: NSMenu) {
		let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
		item.submenu = submenu
		main.addItem(item)
	}

	// MARK: server

	/// Runs the bundled start-server.sh synchronously and returns the panel
	/// URL it prints on success, or nil if it exited nonzero.
	private func startServer() -> URL? {
		guard let scriptPath = Bundle.main.path(forResource: "start-server", ofType: "sh") else {
			return nil
		}
		let process = Process()
		process.executableURL = URL(fileURLWithPath: "/bin/bash")
		process.arguments = [scriptPath]
		let pipe = Pipe()
		process.standardOutput = pipe
		do {
			try process.run()
		} catch {
			return nil
		}
		process.waitUntilExit()
		guard process.terminationStatus == 0 else { return nil }
		let data = pipe.fileHandleForReading.readDataToEndOfFile()
		let out = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
		guard let out, let url = URL(string: out) else { return nil }
		return url
	}

	private func fail(_ message: String) {
		let alert = NSAlert()
		alert.messageText = "personalui"
		alert.informativeText = message
		alert.runModal()
		NSApp.terminate(nil)
	}
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
