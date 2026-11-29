import CryptoKit
import ExpoModulesCore
import Foundation
import LocalAuthentication
import Security

/// Hardware-backed P-256 controller keys.
///
/// The private keys are created as permanent Secure Enclave keys and never
/// leave the enclave. JS receives only public keys, signatures, and ECDH
/// shared secrets. Signing keys can require biometric access control; the
/// encryption key is hardware-backed but does not prompt so that inbound
/// envelopes can be opened while the app is in the background.
public final class ControllerKeysModule: Module {
  private let keychainService = "ai.mebular.controller"

  public func definition() -> ModuleDefinition {
    Name("MebularControllerKeys")

    AsyncFunction("isAvailable") { () -> [String: Any] in
      let secureEnclave = SecureEnclave.isAvailable
      let context = LAContext()
      var biometricError: NSError?
      let biometric = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &biometricError)
      return [
        "available": secureEnclave,
        "hardwareBacked": secureEnclave,
        "biometricAvailable": biometric,
        "reason": secureEnclave ? "" : "Secure Enclave is unavailable on this device",
      ]
    }

    AsyncFunction("generate") { (keyId: String, requireBiometric: Bool) throws -> [String: Any] in
      guard SecureEnclave.isAvailable else {
        throw Exception(name: "KEY_UNAVAILABLE", description: "Secure Enclave is unavailable")
      }
      if requireBiometric {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
          throw Exception(name: "BIOMETRIC_UNAVAILABLE", description: "Biometric authentication is not available")
        }
      }

      try self.deleteKeysIfPresent(keyId: keyId)

      let signTag = self.applicationTag(keyId: keyId, purpose: "sign")
      let encTag = self.applicationTag(keyId: keyId, purpose: "enc")
      let signKey = try self.createKey(
        tag: signTag,
        requireBiometric: requireBiometric,
        accessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      )
      let encKey = try self.createKey(
        tag: encTag,
        requireBiometric: false,
        accessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      )
      UserDefaults.standard.set(requireBiometric, forKey: self.biometricMarker(keyId: keyId))

      return try self.keyInfo(
        keyId: keyId,
        signKey: signKey,
        encKey: encKey,
        biometricProtected: requireBiometric
      )
    }

    AsyncFunction("getKeys") { (keyId: String) throws -> [String: Any] in
      guard let signKey = try self.findKey(tag: self.applicationTag(keyId: keyId, purpose: "sign")),
            let encKey = try self.findKey(tag: self.applicationTag(keyId: keyId, purpose: "enc")) else {
        throw Exception(name: "KEY_NOT_FOUND", description: "Controller keys are not present")
      }
      let protected = UserDefaults.standard.bool(forKey: self.biometricMarker(keyId: keyId))
      return try self.keyInfo(
        keyId: keyId,
        signKey: signKey,
        encKey: encKey,
        biometricProtected: protected
      )
    }

    AsyncFunction("sign") { (keyId: String, dataBase64Url: String, _: String) throws -> String in
      guard let key = try self.findKey(tag: self.applicationTag(keyId: keyId, purpose: "sign")) else {
        throw Exception(name: "KEY_NOT_FOUND", description: "Signing key is not present")
      }
      let message = try self.decodeBase64Url(dataBase64Url)
      var error: Unmanaged<CFError>?
      guard let signatureData = SecKeyCreateSignature(
        key,
        .ecdsaSignatureMessageX962SHA256,
        message as CFData,
        &error
      ) else {
        self.throwSecurityError(error, fallback: "Signing failed")
      }
      let raw = try self.derSignatureToRaw(signatureData as Data)
      return self.encodeBase64Url(raw)
    }

    AsyncFunction("ecdh") { (keyId: String, peerPublicKeyBase64Url: String, _: String) throws -> String in
      guard let privateKey = try self.findKey(tag: self.applicationTag(keyId: keyId, purpose: "enc")) else {
        throw Exception(name: "KEY_NOT_FOUND", description: "Encryption key is not present")
      }
      let peerData = try self.decodeBase64Url(peerPublicKeyBase64Url)
      guard peerData.count == 65, peerData.first == 0x04 else {
        throw Exception(name: "BAD_PEER_KEY", description: "Peer key must be an uncompressed P-256 key")
      }
      let peerAttributes: [String: Any] = [
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
        kSecAttrKeyClass as String: kSecAttrKeyClassPublic,
        kSecAttrKeySizeInBits as String: 256,
      ]
      var error: Unmanaged<CFError>?
      guard let peerKey = SecKeyCreateWithData(peerData as CFData, peerAttributes as CFDictionary, &error) else {
        self.throwSecurityError(error, fallback: "Peer key is invalid")
      }
      let params: [String: Any] = [
        SecKeyKeyExchangeParameter.requestedSize.rawValue: 32,
      ]
      guard let sharedData = SecKeyCopyKeyExchangeResult(
        privateKey,
        .ecdhKeyExchangeStandard,
        peerKey,
        params as CFDictionary,
        &error
      ) else {
        self.throwSecurityError(error, fallback: "Key agreement failed")
      }
      let shared = sharedData as Data
      guard shared.count == 32 else {
        throw Exception(name: "ECDH_FAILED", description: "Unexpected shared secret length")
      }
      return self.encodeBase64Url(shared)
    }

    AsyncFunction("authenticate") { (reason: String, promise: Promise) in
      let context = LAContext()
      var error: NSError?
      guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
        promise.reject("BIOMETRIC_UNAVAILABLE", "Biometric authentication is unavailable")
        return
      }
      context.evaluatePolicy(
        .deviceOwnerAuthenticationWithBiometrics,
        localizedReason: reason
      ) { success, evaluationError in
        if success {
          promise.resolve(true)
        } else {
          promise.reject("BIOMETRIC_FAILED", evaluationError?.localizedDescription ?? "Authentication failed")
        }
      }
    }

    AsyncFunction("deleteKeys") { (keyId: String) throws in
      try self.deleteKeysIfPresent(keyId: keyId)
    }
  }

  private func applicationTag(keyId: String, purpose: String) -> Data {
    Data("\(keychainService).\(keyId).\(purpose)".utf8)
  }

  private func biometricMarker(keyId: String) -> String {
    "\(keychainService).\(keyId).biometric"
  }

  private func createKey(
    tag: Data,
    requireBiometric: Bool,
    accessible: CFString
  ) throws -> SecKey {
    var privateAttributes: [String: Any] = [
      kSecAttrIsPermanent as String: true,
      kSecAttrApplicationTag as String: tag,
    ]

    if requireBiometric {
      var accessError: Unmanaged<CFError>?
      guard let access = SecAccessControlCreateWithFlags(
        nil,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .biometryCurrentSet],
        &accessError
      ) else {
        throw Exception(name: "KEY_CREATE_FAILED", description: "Could not create biometric access control")
      }
      privateAttributes[kSecAttrAccessControl as String] = access
    } else {
      privateAttributes[kSecAttrAccessible as String] = accessible
    }

    let attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs as String: privateAttributes,
    ]

    var error: Unmanaged<CFError>?
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
      throwSecurityError(error, fallback: "Could not create hardware-backed key")
    }
    return key
  }

  private func findKey(tag: Data) throws -> SecKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: tag,
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnRef as String: true,
      kSecMatchLimit as String: kSecMatchLimitOne,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess, let key = item as? SecKey else {
      throw Exception(name: "KEYCHAIN_ERROR", description: "Could not read controller key (\(status))")
    }
    return key
  }

  private func deleteKeysIfPresent(keyId: String) throws {
    for purpose in ["sign", "enc"] {
      let query: [String: Any] = [
        kSecClass as String: kSecClassKey,
        kSecAttrApplicationTag as String: applicationTag(keyId: keyId, purpose: purpose),
        kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      ]
      let status = SecItemDelete(query as CFDictionary)
      if status != errSecSuccess && status != errSecItemNotFound {
        throw Exception(name: "KEYCHAIN_ERROR", description: "Could not delete controller key (\(status))")
      }
    }
    UserDefaults.standard.removeObject(forKey: biometricMarker(keyId: keyId))
  }

  private func keyInfo(
    keyId: String,
    signKey: SecKey,
    encKey: SecKey,
    biometricProtected: Bool
  ) throws -> [String: Any] {
    guard let signPublic = SecKeyCopyPublicKey(signKey),
          let encPublic = SecKeyCopyPublicKey(encKey) else {
      throw Exception(name: "KEY_CREATE_FAILED", description: "Could not export public keys")
    }
    var error: Unmanaged<CFError>?
    guard let signData = SecKeyCopyExternalRepresentation(signPublic, &error) else {
      throwSecurityError(error, fallback: "Could not export signing public key")
    }
    guard let encData = SecKeyCopyExternalRepresentation(encPublic, &error) else {
      throwSecurityError(error, fallback: "Could not export encryption public key")
    }
    return [
      "keyId": keyId,
      "signPublicKey": encodeBase64Url(signData as Data),
      "encPublicKey": encodeBase64Url(encData as Data),
      "signBiometricProtected": biometricProtected,
      "hardwareBacked": SecureEnclave.isAvailable,
    ]
  }

  private func throwSecurityError(_ error: Unmanaged<CFError>?, fallback: String) -> Never {
    if let error = error?.takeRetainedValue() {
      let message = (error as Error).localizedDescription
      throw Exception(name: "KEY_OPERATION_FAILED", description: message)
    }
    throw Exception(name: "KEY_OPERATION_FAILED", description: fallback)
  }

  private func encodeBase64Url(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  private func decodeBase64Url(_ value: String) throws -> Data {
    var base64 = value
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let padding = (4 - (base64.count % 4)) % 4
    base64 += String(repeating: "=", count: padding)
    guard let data = Data(base64Encoded: base64) else {
      throw Exception(name: "BAD_INPUT", description: "Invalid base64url input")
    }
    return data
  }

  /// Security.framework returns ASN.1 DER ECDSA signatures; the protocol and
  /// WebCrypto use raw 64-byte r||s. Keep the wire format identical.
  private func derSignatureToRaw(_ der: Data) throws -> Data {
    let bytes = [UInt8](der)
    guard bytes.count > 8, bytes[0] == 0x30 else {
      throw Exception(name: "SIGNATURE_FORMAT", description: "Unexpected signature encoding")
    }
    var index = 2
    if bytes[1] & 0x80 != 0 {
      index = 2 + Int(bytes[1] & 0x7F)
    }
    guard index + 2 <= bytes.count, bytes[index] == 0x02 else {
      throw Exception(name: "SIGNATURE_FORMAT", description: "Missing r integer")
    }
    let rLength = Int(bytes[index + 1])
    var r = Array(bytes[(index + 2)..<(index + 2 + rLength)])
    index = index + 2 + rLength
    guard index + 2 <= bytes.count, bytes[index] == 0x02 else {
      throw Exception(name: "SIGNATURE_FORMAT", description: "Missing s integer")
    }
    let sLength = Int(bytes[index + 1])
    var s = Array(bytes[(index + 2)..<(index + 2 + sLength)])
    while r.count > 32 && r.first == 0 { r.removeFirst() }
    while s.count > 32 && s.first == 0 { s.removeFirst() }
    guard r.count <= 32, s.count <= 32 else {
      throw Exception(name: "SIGNATURE_FORMAT", description: "ECDSA component is too large")
    }
    let paddedR = [UInt8](repeating: 0, count: 32 - r.count) + r
    let paddedS = [UInt8](repeating: 0, count: 32 - s.count) + s
    return Data(paddedR + paddedS)
  }
}
