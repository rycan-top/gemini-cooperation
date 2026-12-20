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
    func stopAxGrantWatchTimer() {
        axGrantPollTimer?.invalidate()
        axGrantPollTimer = nil
        axGrantPollRemaining = 0
    }

    /// Lightweight watcher while Accessibility is not yet granted so flipping the
    /// System Settings switch dismisses the warning banner immediately without
    /// requiring the user to click "重新检测".
    func startAxGrantWatchTimer(durationSeconds: Int = 120) {
        stopAxGrantWatchTimer()
        if AXIsProcessTrusted() {
            lastKnownAxTrusted = true
            pushPermissionsStatusToWeb(reqId: "")
            return
        }
        lastKnownAxTrusted = false
        axGrantPollRemaining = max(10, Int(Double(durationSeconds) / 1.2))
        axGrantPollTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: true) { [weak self] _ in
            guard let self, !self.isTerminatingApp else {
                self?.stopAxGrantWatchTimer()
                return
            }
            let trusted = AXIsProcessTrusted()
            if trusted != self.lastKnownAxTrusted {
                self.lastKnownAxTrusted = trusted
                self.pushPermissionsStatusToWeb(reqId: "")
            }
            if trusted {
                self.stopAxGrantWatchTimer()
                return
            }
            self.axGrantPollRemaining -= 1
            if self.axGrantPollRemaining <= 0 {
                self.stopAxGrantWatchTimer()
            }
        }
    }

    @objc func openAccessibilitySettings() {
        startAxGrantWatchTimer(durationSeconds: 180)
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
