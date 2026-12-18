import ApplicationServices
import Carbon
import Cocoa
import CryptoKit
import ServiceManagement
import UserNotifications
import WebKit
#if SPARKLE_ENABLED
import Sparkle
#endif


// Onboarding wizard entry + permission settings shortcuts.
// Wizard UI lives in web client; permissions are requested lazily on first use.

extension AppDelegate {
    @objc func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc func openNotificationSettings() {
        let primary = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")
        let fallback = URL(string: "x-apple.systempreferences:com.apple.preference.notifications")
        if let primary, NSWorkspace.shared.open(primary) {
            return
        }
        if let fallback {
            NSWorkspace.shared.open(fallback)
        }
    }

    @objc func openOnboardingWizardAction() {
        showPanel()
        webView?.evaluateJavaScript("window.__openOnboardingWizard && window.__openOnboardingWizard();", completionHandler: nil)
    }
}
