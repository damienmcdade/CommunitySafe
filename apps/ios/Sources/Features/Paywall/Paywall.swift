import Combine
import OSLog
import StoreKit
import SwiftUI
import UIKit
import WidgetKit

// Verification policy: anything that GRANTS Premium (the currentEntitlements
// sweep, the purchase success branch, the Transaction.updates flip) requires a
// `.verified` payload — a forged JWS must never unlock Premium or the widget.
// `.finish()` bookkeeping stays permissive: Apple already charged for those,
// and refusing to finish one just makes StoreKit redeliver it forever.

/// Sandbox receipts fail device verification for genuine transactions during
/// App Review, so accept unverified there — never in production.
private var allowsUnverifiedTransactions: Bool {
    #if DEBUG
    return true
    #else
    // `appStoreReceiptURL` is a deprecated StoreKit 1 API, but it still returns
    // the correct path on iOS 16+/Catalyst and is the only SYNCHRONOUS sandbox
    // signal available — expect a deprecation warning here.
    return Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt"
    #endif
}

private let storeLog = Logger(subsystem: "app.communitysafe", category: "storekit")

@MainActor
final class PremiumManager: ObservableObject {
    static let productID = "app.communitysafe.premium_monthly"
    static let yearlyProductID = "app.communitysafe.premium_yearly"

    enum Plan { case monthly, yearly }

    // Mirrored into the shared App Group so the widget can gate its
    // content on the subscription too.
    @Published private(set) var isPremium = false {
        didSet { Self.syncWidgetEntitlement(isPremium) }
    }
    @Published private(set) var isLoading = true
    /// True when StoreKit never returned the products. The paywall shows a
    /// retry affordance instead of a price it cannot honour.
    @Published private(set) var productsFailedToLoad = false
    @Published var product: Product?                     // monthly
    @Published private(set) var yearlyProduct: Product?  // annual (nil until approved/available)
    /// Annual is pre-selected — the anchor that makes the yearly price read as
    /// the obvious value. Falls back to monthly when yearly isn't offered.
    @Published var selectedPlan: Plan = .yearly
    // Non-nil only when the intro offer is a free trial AND this Apple Account
    // is still eligible for it — advertising a trial the user can't get is
    // itself a 3.1.2 violation. Cached per plan so switching plans stays honest.
    @Published private(set) var monthlyTrialText: String?
    @Published private(set) var yearlyTrialText: String?

    /// The product the CTA will buy.
    var selectedProduct: Product? {
        selectedPlan == .yearly ? (yearlyProduct ?? product) : product
    }

    /// Trial text for the currently selected plan.
    var trialText: String? {
        (selectedPlan == .yearly && yearlyProduct != nil) ? yearlyTrialText : monthlyTrialText
    }

    /// "SAVE 37%" badge value: how much the annual plan saves vs 12 months of
    /// monthly, computed from the live store prices so a reprice never lies.
    var yearlySavingsPercent: Int? {
        guard let m = product?.price, let y = yearlyProduct?.price, m > 0 else { return nil }
        let full = m * 12
        guard full > y else { return nil }
        let pct = (full - y) / full * 100
        return Int((pct as NSDecimalNumber).doubleValue.rounded())
    }

    private var updateTask: Task<Void, Never>?

    init() {
        updateTask = Task { await self.observeTransactions() }
        Task { await self.refresh() }
    }

    deinit {
        updateTask?.cancel()
    }

    func refresh() async {
        isLoading = true
        defer { isLoading = false }

        // Retry with backoff: a single flaky StoreKit round-trip used to leave
        // the paywall with no Product for the whole session, which meant a
        // placeholder price and a buy button that could never complete.
        var products: [Product] = []
        for attempt in 0..<3 {
            products = (try? await Product.products(for: [Self.productID, Self.yearlyProductID])) ?? []
            if !products.isEmpty { break }
            if attempt < 2 {
                try? await Task.sleep(nanoseconds: UInt64((attempt + 1)) * 700_000_000)
            }
        }
        productsFailedToLoad = products.isEmpty
        if let p = products.first(where: { $0.id == Self.productID }) {
            product = p
            monthlyTrialText = await Self.trialText(for: p)
        }
        if let y = products.first(where: { $0.id == Self.yearlyProductID }) {
            yearlyProduct = y
            yearlyTrialText = await Self.trialText(for: y)
        }
        // Yearly not live (yet, or pulled) → the paywall quietly offers monthly only.
        if yearlyProduct == nil { selectedPlan = .monthly }

        await checkEntitlement()
    }

    func purchase() async throws {
        guard let product = selectedProduct else { return }
        let result = try await product.purchase()
        switch result {
        case .success(let verification):
            // Apple has processed the payment at this point, so ALWAYS finish
            // (an unfinished transaction redelivers forever). Premium itself is
            // GRANTED only from a signed payload — a forged purchase result
            // must not unlock the app or the widget. `.unverified` occurs
            // spuriously in the App Store sandbox (which App Review uses) for
            // real paid transactions, so it is honored there; in production we
            // fall back to re-reading the entitlement rather than taking the
            // customer's money and leaving them on the paywall.
            switch verification {
            case .verified(let tx):
                await tx.finish()
                isPremium = true
            case .unverified(let tx, let error):
                await tx.finish()
                if allowsUnverifiedTransactions {
                    isPremium = true
                } else {
                    storeLog.error("unverified purchase payload: \(error.localizedDescription, privacy: .public)")
                    await checkEntitlement()
                }
            }
        case .pending, .userCancelled:
            break
        @unknown default:
            break
        }
    }

    func restorePurchases() async {
        try? await AppStore.sync()
        await checkEntitlement()
    }

    private static func trialText(for product: Product) async -> String? {
        guard let sub = product.subscription,
              let offer = sub.introductoryOffer,
              offer.paymentMode == .freeTrial,
              await sub.isEligibleForIntroOffer else { return nil }
        let p = offer.period
        let unit: String
        switch p.unit {
        case .day: unit = "day"
        case .week: unit = "week"
        case .month: unit = "month"
        case .year: unit = "year"
        @unknown default: unit = "day"
        }
        return "\(p.value)-\(unit) free trial"
    }

    private func checkEntitlement() async {
        var ownActive = false
        var ownOriginalID: String?
        var ownExpires: Date?
        var ownProductID = Self.productID
        for await result in Transaction.currentEntitlements {
            // Entitlement-GRANTING read: an unsigned payload here would unlock
            // Premium (and the widget) for free, so it must verify. Unverified
            // is accepted only in the sandbox, where device verification fails
            // spuriously for genuine transactions (see purchase()).
            let tx: StoreKit.Transaction
            switch result {
            case .verified(let t):
                tx = t
            case .unverified(let t, let error):
                guard allowsUnverifiedTransactions else {
                    storeLog.error("ignoring unverified entitlement for \(t.productID, privacy: .public): \(error.localizedDescription, privacy: .public)")
                    continue
                }
                tx = t
            }
            if tx.productID == Self.productID || tx.productID == Self.yearlyProductID {
                ownActive = tx.revocationDate == nil
                ownOriginalID = String(tx.originalID)
                ownExpires = tx.expirationDate
                ownProductID = tx.productID
                // Keep scanning if this one is revoked — the other plan may
                // still hold an active entitlement.
                if ownActive { break }
            }
        }
        // Report our own subscription so the standalone widget app can honor it
        // (and stops when it lapses). Then, if we're not subscribed here, carry
        // over a subscription the family already has in the widget app so they
        // never pay twice for the same service. Both are best-effort/fail-soft.
        await CrossAppEntitlement.report(
            productID: ownProductID, source: "main",
            active: ownActive, originalID: ownOriginalID, expires: ownExpires)
        if ownActive {
            isPremium = true
            return
        }
        isPremium = await CrossAppEntitlement.siblingActive(excludingProductID: ownProductID)
    }

    private static func syncWidgetEntitlement(_ active: Bool) {
        let defaults = UserDefaults(suiteName: "group.app.communitysafe")
        if defaults?.bool(forKey: "premium_active") != active {
            defaults?.set(active, forKey: "premium_active")
            WidgetCenter.shared.reloadAllTimelines()
        }
    }

    private func observeTransactions() async {
        for await result in Transaction.updates {
            // Two jobs, opposite policies: flipping `isPremium` on GRANTS
            // access, so it needs a signed payload; finishing stays permissive —
            // leaving a transaction unfinished makes StoreKit redeliver it forever.
            let tx: StoreKit.Transaction
            let mayGrant: Bool
            switch result {
            case .verified(let t):
                tx = t
                mayGrant = true
            case .unverified(let t, let error):
                tx = t
                mayGrant = allowsUnverifiedTransactions
                if !mayGrant {
                    storeLog.error("unverified transaction update for \(t.productID, privacy: .public): \(error.localizedDescription, privacy: .public)")
                }
            }
            if tx.productID == Self.productID || tx.productID == Self.yearlyProductID {
                if tx.revocationDate != nil {
                    // A revocation only ever REMOVES access, so honor it
                    // regardless of whether the payload verified.
                    isPremium = false
                } else if mayGrant {
                    isPremium = true
                }
            }
            await tx.finish()
        }
    }
}

struct PaywallView: View {
    @EnvironmentObject private var premium: PremiumManager
    @Environment(\.dismiss) private var dismiss
    @State private var isPurchasing = false
    @State private var errorMessage: String?

    // Guideline 3.1.2: the paywall must include functional links to the
    // Terms of Use (EULA) and Privacy Policy.
    private static let termsURL = URL(string: "https://www.communitysafe.app/terms")!
    private static let privacyURL = URL(string: "https://www.communitysafe.app/privacy")!

    let blue = Color(red: 0.10, green: 0.45, blue: 0.85)
    let green = Color(red: 0.3, green: 0.75, blue: 0.4)

    /// Only ever the live StoreKit price. When products haven't loaded the UI
    /// shows a retry rather than inventing a number the purchase can't match.
    var displayPrice: String {
        premium.selectedProduct?.displayPrice ?? "—"
    }

    /// "month"/"year" for the selected plan — keeps the CTA and legal copy honest.
    var unitText: String {
        (premium.selectedPlan == .yearly && premium.yearlyProduct != nil) ? "year" : "month"
    }

    /// One selectable plan row: price-forward, with an optional value badge.
    @ViewBuilder
    private func planCard(title: String, price: String, caption: String,
                          badge: String?, selected: Bool, onTap: @escaping () -> Void) -> some View {
        Button(action: onTap) {
            HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 22))
                    .foregroundStyle(selected ? blue : Color.secondary.opacity(0.5))
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        Text(title).font(.headline).foregroundStyle(.primary)
                        if let badge {
                            Text(badge)
                                .font(.system(size: 10, weight: .heavy))
                                .padding(.horizontal, 7).padding(.vertical, 3)
                                .background(blue, in: Capsule())
                                .foregroundStyle(.white)
                        }
                    }
                    Text(caption).font(.caption2).foregroundStyle(.secondary)
                }
                Spacer()
                // 3.1.2(c): the billed amount is the boldest element in the card.
                Text(price)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(selected ? blue : .primary)
            }
            .padding(.horizontal, 16).padding(.vertical, 14)
            .background(
                RoundedRectangle(cornerRadius: 16)
                    .fill(Color(.secondarySystemBackground).opacity(selected ? 1 : 0.6))
                    .overlay(RoundedRectangle(cornerRadius: 16)
                        .stroke(selected ? blue : Color(.separator), lineWidth: selected ? 1.5 : 1))
            )
        }
        .buttonStyle(.plain)
    }

    var body: some View {
        ZStack {
            Color(.systemBackground).ignoresSafeArea()

            ScrollView {
                VStack(spacing: 28) {
                    // Hero
                    VStack(spacing: 12) {
                        ZStack {
                            Circle()
                                .fill(blue.opacity(0.15))
                                .frame(width: 110, height: 110)
                            Image(systemName: "shield.checkerboard")
                                .font(.system(size: 54))
                                .foregroundStyle(blue)
                        }
                        Text("CommunitySafe Premium")
                            .font(.title)
                            .fontWeight(.black)
                        Text("Watch every place that matters to you.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .padding(.top, 48)

                    // Features
                    VStack(spacing: 14) {
                        // These must describe what Premium ACTUALLY unlocks in
                        // this binary. The previous list advertised AI area
                        // briefs, a route planner and live location sharing +
                        // SOS, none of which exist in the app.
                        FeatureRow(icon: "mappin.and.ellipse", color: blue, title: "Up to \(PlacesStore.maxPlaces) saved places", detail: "Home, work, school, family — the free plan includes \(PremiumGate.freePlaceLimit)")
                        FeatureRow(icon: "bell.badge.fill", color: .orange, title: "Arrival & departure alerts", detail: "Get told when you reach or leave a saved place, with that area's current grade")
                        FeatureRow(icon: "moon.zzz.fill", color: .purple, title: "Works in the background", detail: "Alerts arrive even when CommunitySafe isn't open")
                        FeatureRow(icon: "checkmark.seal.fill", color: green, title: "Everything else stays free", detail: "Grades, the map, trends and safety check-ins never need Premium")
                    }
                    .padding(.horizontal)

                    // Price block. Guideline 3.1.2(c): the billed amount must be
                    // the most clear and conspicuous pricing element — larger,
                    // bolder, and above any free-trial mention. Annual anchored
                    // first with the save badge; collapses to the classic single
                    // monthly block when the yearly product isn't live yet.
                    if let yearly = premium.yearlyProduct {
                        VStack(spacing: 10) {
                            planCard(
                                title: "Annual",
                                price: "\(yearly.displayPrice)/year",
                                caption: "Auto-renews yearly. Cancel anytime.",
                                badge: premium.yearlySavingsPercent.map { "BEST VALUE · SAVE \($0)%" },
                                selected: premium.selectedPlan == .yearly
                            ) { premium.selectedPlan = .yearly }
                            planCard(
                                title: "Monthly",
                                price: premium.product.map { "\($0.displayPrice)/month" } ?? "—",
                                caption: "Auto-renews monthly. Cancel anytime.",
                                badge: nil,
                                selected: premium.selectedPlan == .monthly
                            ) { premium.selectedPlan = .monthly }
                            if let trialText = premium.trialText {
                                Text("Includes a \(trialText), then \(displayPrice)/\(unitText)")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal)
                    } else {
                        VStack(spacing: 6) {
                            HStack(alignment: .firstTextBaseline, spacing: 5) {
                                Text(displayPrice)
                                    .font(.system(size: 46, weight: .black, design: .rounded))
                                    .foregroundStyle(.primary)
                                Text("per month")
                                    .font(.title3.weight(.semibold))
                                    .foregroundStyle(.primary)
                            }
                            Text("Auto-renews monthly. Cancel anytime.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            if let trialText = premium.trialText {
                                Text("Includes a \(trialText), then \(displayPrice)/month")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    // Error
                    if let errorMessage {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(.red)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                    }

                    // Store unreachable: say so and offer a retry, rather than
                    // showing a dead button under an invented price.
                    if premium.productsFailedToLoad {
                        VStack(spacing: 8) {
                            Text("Couldn't reach the App Store to load pricing.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Button("Try again") { Task { await premium.refresh() } }
                                .buttonStyle(.bordered)
                        }
                        .padding(.bottom, 4)
                    }

                    // CTA
                    VStack(spacing: 12) {
                        Button {
                            Task { await doPurchase() }
                        } label: {
                            Group {
                                if isPurchasing {
                                    ProgressView().tint(.white)
                                } else {
                                    // The CTA states the billed amount (3.1.2(c));
                                    // it must not lead with the free trial.
                                    Text("Subscribe for \(displayPrice)/\(unitText)")
                                        .fontWeight(.black)
                                }
                            }
                            .frame(maxWidth: .infinity)
                            .frame(height: 54)
                            .background(blue)
                            .foregroundStyle(.white)
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                        }
                        .disabled(isPurchasing || premium.selectedProduct == nil)

                        Button("Restore Purchases") {
                            Task { await premium.restorePurchases() }
                        }
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal)

                    // Apple-required auto-renewal disclosure (3.1.2).
                    Text("Payment of \(displayPrice) per \(unitText) is charged to your Apple Account at confirmation of purchase\(premium.trialText != nil ? ", after the free trial ends" : ""). The subscription auto-renews at \(displayPrice)/\(unitText) unless cancelled at least 24 hours before the end of the current period. Manage or cancel anytime in your Apple Account settings.")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)

                    HStack(spacing: 16) {
                        Link("Terms of Use", destination: Self.termsURL)
                        Text("·").foregroundStyle(.tertiary)
                        Link("Privacy Policy", destination: Self.privacyURL)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                    .padding(.bottom, 40)
                }
            }
        }
        // A visible way out (HIG: paywalls must be easy to dismiss). On iPad the
        // form sheet's swipe-down is not obvious, which reads as a trap.
        .overlay(alignment: .topTrailing) {
            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 28))
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(.secondary)
            }
            .padding(16)
            .accessibilityLabel("Close")
        }
        .onChange(of: premium.isPremium) { _, active in
            if active { dismiss() }
        }
    }

    private func doPurchase() async {
        isPurchasing = true
        errorMessage = nil
        do {
            try await premium.purchase()
        } catch {
            errorMessage = error.localizedDescription
        }
        isPurchasing = false
    }
}

private struct FeatureRow: View {
    let icon: String
    let color: Color
    let title: String
    let detail: String

    var body: some View {
        HStack(spacing: 16) {
            ZStack {
                RoundedRectangle(cornerRadius: 10)
                    .fill(color.opacity(0.12))
                    .frame(width: 44, height: 44)
                Image(systemName: icon)
                    .foregroundStyle(color)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.subheadline).fontWeight(.semibold)
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
        }
    }
}

/// Cross-app subscription carryover.
///
/// CommunitySafe and the standalone CommunitySafe Widget app are SEPARATE App
/// Store products, so StoreKit's per-app entitlements can't see each other. Each
/// app reports its active subscription to a shared backend keyed by the device's
/// `identifierForVendor` (identical across our same-team apps on one device), and
/// checks whether the sibling app holds an active subscription — so a subscriber
/// to one app is never charged twice for the same service in the other.
///
/// Same-device only (identifierForVendor is per-device); cross-device carryover
/// would require account login. Best-effort and fail-soft: any network failure
/// simply leaves the app on its own StoreKit result.
enum CrossAppEntitlement {
    private static let base = "https://communitysafe-api-production.up.railway.app"

    private static var deviceId: String? {
        UIDevice.current.identifierForVendor?.uuidString
    }

    /// Tell the backend about THIS app's subscription so the sibling app can
    /// honor it. A lapse is conveyed by `active == false` (expires the row now);
    /// a natural expiry needs no call — the reported `expires` date passes on its
    /// own. No-ops when there's no transaction to report (never subscribed).
    static func report(productID: String, source: String, active: Bool,
                       originalID: String?, expires: Date?) async {
        guard let deviceId, let originalID, let expires else { return }
        guard let url = URL(string: "\(base)/entitlement/report") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 10
        let body: [String: Any] = [
            "deviceId": deviceId,
            "productId": productID,
            "originalTransactionId": originalID,
            "source": source,
            "expiresDate": Int(expires.timeIntervalSince1970 * 1000),
            "active": active,
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        _ = try? await URLSession.shared.data(for: req)
    }

    /// Does the SIBLING app hold an active subscription on this device? Excludes
    /// our own product so we only ever count carryover, never our own sub.
    static func siblingActive(excludingProductID productID: String) async -> Bool {
        guard let deviceId,
              let encoded = productID.addingPercentEncoding(withAllowedCharacters: .csUrlQueryValueAllowed),
              let url = URL(string: "\(base)/entitlement/check?deviceId=\(deviceId)&exclude=\(encoded)")
        else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 10
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let premium = json["premium"] as? Bool
        else { return false }
        return premium
    }
}

private extension CharacterSet {
    /// Query-value-safe set (no "&"/"="/"+"), so a product id can't break the URL.
    static let csUrlQueryValueAllowed: CharacterSet = {
        var s = CharacterSet.urlQueryAllowed
        s.remove(charactersIn: "&=+")
        return s
    }()
}
