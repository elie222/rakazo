// Contacts: the people in the Mac's Contacts app, read only.
//
//   access   asks macOS once; denied when the person refused or turned it off
//   search   {query, limit}: contacts matching a name, email address or phone number

import Contacts
import Foundation

enum ContactsApp {
  static let store = CNContactStore()
  static let keys: [CNKeyDescriptor] = [
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
    CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactEmailAddressesKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor,
  ]

  static let commands: [String: Command] = [
    "access": { _ in
      try requestAccess()
      return true
    },
    "search": { input in
      guard authorized() else { throw HelperError.denied }
      let query = try field(input, "query", as: String.self)
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let limit: Int = try field(input, "limit")
      guard !query.isEmpty, limit > 0 else { throw HelperError(code: "failed") }
      let request = CNContactFetchRequest(keysToFetch: keys)
      let matches = matcher(query)
      if matches == nil { request.predicate = CNContact.predicateForContacts(matchingName: query) }
      var found: [[String: Any]] = []
      try store.enumerateContacts(with: request) { contact, stop in
        guard matches?(contact) ?? true else { return }
        found.append(contactInfo(contact))
        if found.count >= limit { stop.pointee = true }
      }
      return found
    },
  ]

  static func authorized() -> Bool {
    CNContactStore.authorizationStatus(for: .contacts) == .authorized
  }

  static func requestAccess() throws {
    if authorized() { return }
    guard CNContactStore.authorizationStatus(for: .contacts) == .notDetermined else {
      throw HelperError.denied
    }
    let answered = DispatchSemaphore(value: 0)
    var granted = false
    store.requestAccess(for: .contacts) { allowed, _ in
      granted = allowed
      answered.signal()
    }
    answered.wait()
    guard granted else { throw HelperError.denied }
  }

  /// Part of an address matches emails and a run of digits matches phone numbers, anywhere in
  /// them; Contacts' own predicates only match whole values. Anything else is a name, which
  /// Contacts searches itself (nil).
  static func matcher(_ query: String) -> ((CNContact) -> Bool)? {
    if query.contains("@") {
      return { contact in
        contact.emailAddresses.contains {
          ($0.value as String).range(of: query, options: .caseInsensitive) != nil
        }
      }
    }
    let phoneCharacters = CharacterSet.decimalDigits.union(CharacterSet(charactersIn: " +-()."))
    let digits = phoneDigits(query)
    guard digits.count >= 3, query.unicodeScalars.allSatisfy(phoneCharacters.contains) else {
      return nil
    }
    return { contact in
      contact.phoneNumbers.contains {
        phoneDigits($0.value.stringValue).contains(digits)
      }
    }
  }

  static func phoneDigits(_ text: String) -> String {
    text.unicodeScalars.compactMap { scalar in
      guard scalar.properties.numericType == .decimal else { return nil }
      return Character(scalar).wholeNumberValue.map(String.init)
    }.joined()
  }

  /// Fields are cut to the length the app accepts, so one long field never hides the whole card.
  static func text(_ value: String) -> String { clipped(value, maxText: 512) }

  static func contactInfo(_ contact: CNContact) -> [String: Any] {
    var item: [String: Any] = [
      "name": text(CNContactFormatter.string(from: contact, style: .fullName) ?? ""),
      "emails": contact.emailAddresses.prefix(20).map { text($0.value as String) },
      "phones": contact.phoneNumbers.prefix(20).map { text($0.value.stringValue) },
    ]
    if !contact.organizationName.isEmpty { item["organization"] = text(contact.organizationName) }
    return item
  }
}
