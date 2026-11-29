package ai.mebular.controllerkeys

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.KeyAgreement
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

/**
 * Android Keystore implementation of the Mebular controller key module.
 *
 * The signing key may require strong biometric authentication per use; the
 * key-agreement key is hardware-backed but does not prompt so inbound
 * envelopes can be opened without a foreground biometric ceremony. Private
 * keys never leave the Keystore; JS only sees public keys, signatures, and
 * ECDH shared secrets.
 */
class ControllerKeysModule : Module() {
  private val keyStore: KeyStore
    get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  private val preferences
    get() = appContext.reactContext!!.getSharedPreferences("mebular.controller", Context.MODE_PRIVATE)

  override fun definition() = ModuleDefinition {
    Name("MebularControllerKeys")

    AsyncFunction("isAvailable") {
      val biometricAvailable = try {
        val manager = appContext.reactContext!!.getSystemService(Context.BIOMETRIC_SERVICE) as BiometricManager
        manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
          BiometricManager.BIOMETRIC_SUCCESS
      } catch (_: Throwable) {
        false
      }
      mapOf(
        "available" to true,
        "hardwareBacked" to true,
        "biometricAvailable" to biometricAvailable,
        "reason" to ""
      )
    }

    AsyncFunction("generate") { keyId: String, requireBiometric: Boolean ->
      if (requireBiometric && !biometricAvailable()) {
        throw CodedException("BIOMETRIC_UNAVAILABLE", "Biometric authentication is not available", null)
      }
      deleteKeysInternal(keyId)
      generateSignKey(keyId, requireBiometric)
      generateAgreementKey(keyId)
      preferences.edit().putBoolean(marker(keyId), requireBiometric).apply()
      keyInfo(keyId, requireBiometric)
    }

    AsyncFunction("getKeys") { keyId: String ->
      keyInfo(keyId, preferences.getBoolean(marker(keyId), false))
    }

    AsyncFunction("sign") { keyId: String, dataBase64Url: String, reason: String ->
      val data = Base64Url.decode(dataBase64Url)
      val privateKey = privateKey(signAlias(keyId))
      val signature = Signature.getInstance("SHA256withECDSA")
      signature.initSign(privateKey)
      val raw = if (preferences.getBoolean(marker(keyId), false)) {
        signWithBiometric(signature, data, reason)
      } else {
        signature.update(data)
        signature.sign()
      }
      Base64Url.encode(derToRaw(raw))
    }

    AsyncFunction("ecdh") { keyId: String, peerPublicKeyBase64Url: String, _: String ->
      val peerBytes = Base64Url.decode(peerPublicKeyBase64Url)
      if (peerBytes.size != 65 || peerBytes[0] != 0x04.toByte()) {
        throw CodedException("BAD_PEER_KEY", "Peer key must be an uncompressed P-256 key", null)
      }
      val x = BigInteger(1, peerBytes.copyOfRange(1, 33))
      val y = BigInteger(1, peerBytes.copyOfRange(33, 65))
      val parameters = java.security.AlgorithmParameters.getInstance("EC").apply {
        init(ECGenParameterSpec("secp256r1"))
      }.getParameterSpec(java.security.spec.ECParameterSpec::class.java)
      val peerKey = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), parameters))
      val agreement = KeyAgreement.getInstance("ECDH")
      agreement.init(privateKey(encAlias(keyId)))
      agreement.doPhase(peerKey, true)
      val shared = agreement.generateSecret()
      if (shared.size != 32) {
        throw CodedException("ECDH_FAILED", "Unexpected shared secret length", null)
      }
      Base64Url.encode(shared)
    }

    AsyncFunction("authenticate") { reason: String ->
      authenticateWithBiometric(reason)
      true
    }

    AsyncFunction("deleteKeys") { keyId: String ->
      deleteKeysInternal(keyId)
    }
  }

  private fun biometricAvailable(): Boolean {
    return try {
      val manager = appContext.reactContext!!.getSystemService(Context.BIOMETRIC_SERVICE) as BiometricManager
      manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) ==
        BiometricManager.BIOMETRIC_SUCCESS
    } catch (_: Throwable) {
      false
    }
  }

  private fun generateSignKey(keyId: String, requireBiometric: Boolean) {
    val builder = KeyGenParameterSpec.Builder(
      signAlias(keyId),
      KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
    )
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)

    if (requireBiometric) {
      builder.setUserAuthenticationRequired(true)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      } else {
        @Suppress("DEPRECATION")
        builder.setUserAuthenticationValidityDurationSeconds(-1)
      }
      builder.setInvalidatedByBiometricEnrollment(true)
    }

    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
    generator.initialize(builder.build())
    generator.generateKeyPair()
  }

  private fun generateAgreementKey(keyId: String) {
    val builder = KeyGenParameterSpec.Builder(
      encAlias(keyId),
      KeyProperties.PURPOSE_AGREE_KEY
    ).setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))

    val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
    generator.initialize(builder.build())
    generator.generateKeyPair()
  }

  private fun keyInfo(keyId: String, biometricProtected: Boolean): Map<String, Any> {
    val signCertificate = keyStore.getCertificate(signAlias(keyId))
      ?: throw CodedException("KEY_NOT_FOUND", "Signing key is not present", null)
    val encCertificate = keyStore.getCertificate(encAlias(keyId))
      ?: throw CodedException("KEY_NOT_FOUND", "Encryption key is not present", null)

    return mapOf(
      "keyId" to keyId,
      "signPublicKey" to Base64Url.encode(exportUncompressed(signCertificate.publicKey)),
      "encPublicKey" to Base64Url.encode(exportUncompressed(encCertificate.publicKey)),
      "signBiometricProtected" to biometricProtected,
      "hardwareBacked" to true
    )
  }

  private fun exportUncompressed(publicKey: PublicKey): ByteArray {
    val ec = publicKey as? ECPublicKey
      ?: throw CodedException("KEY_FORMAT", "Controller key is not an EC key", null)
    val x = fixed32(ec.w.affineX)
    val y = fixed32(ec.w.affineY)
    return byteArrayOf(0x04) + x + y
  }

  private fun fixed32(value: BigInteger): ByteArray {
    val bytes = value.toByteArray()
    return when {
      bytes.size == 32 -> bytes
      bytes.size == 33 && bytes[0] == 0.toByte() -> bytes.copyOfRange(1, 33)
      bytes.size < 32 -> ByteArray(32 - bytes.size) + bytes
      else -> throw CodedException("KEY_FORMAT", "Invalid EC coordinate", null)
    }
  }

  private fun privateKey(alias: String): PrivateKey {
    val entry = keyStore.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
      ?: throw CodedException("KEY_NOT_FOUND", "Controller key is not present", null)
    return entry.privateKey
  }

  private suspend fun signWithBiometric(
    signature: Signature,
    data: ByteArray,
    reason: String
  ): ByteArray {
    val activity = appContext.currentActivity as? FragmentActivity
      ?: throw CodedException("NO_ACTIVITY", "Approval requires a foreground screen", null)

    return suspendCancellableCoroutine { continuation ->
      val prompt = BiometricPrompt(
        activity,
        ContextCompat.getMainExecutor(activity),
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            try {
              val authSignature = result.cryptoObject?.signature
                ?: signature
              authSignature.update(data)
              continuation.resume(authSignature.sign())
            } catch (error: Throwable) {
              continuation.resumeWithException(
                CodedException("SIGN_FAILED", "Signing failed after authentication", error)
              )
            }
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            continuation.resumeWithException(
              CodedException("BIOMETRIC_FAILED", errString.toString(), null)
            )
          }
        }
      )

      val info = BiometricPrompt.PromptInfo.Builder()
        .setTitle("Mebular")
        .setSubtitle(reason)
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        .setNegativeButtonText("Cancel")
        .build()

      activity.runOnUiThread {
        prompt.authenticate(info, BiometricPrompt.CryptoObject(signature))
      }
    }
  }

  private suspend fun authenticateWithBiometric(reason: String) {
    val activity = appContext.currentActivity as? FragmentActivity
      ?: throw CodedException("NO_ACTIVITY", "Approval requires a foreground screen", null)

    suspendCancellableCoroutine { continuation ->
      val prompt = BiometricPrompt(
        activity,
        ContextCompat.getMainExecutor(activity),
        object : BiometricPrompt.AuthenticationCallback() {
          override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
            continuation.resume(Unit)
          }

          override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
            continuation.resumeWithException(
              CodedException("BIOMETRIC_FAILED", errString.toString(), null)
            )
          }
        }
      )

      val info = BiometricPrompt.PromptInfo.Builder()
        .setTitle("Mebular")
        .setSubtitle(reason)
        .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
        .setNegativeButtonText("Cancel")
        .build()

      activity.runOnUiThread { prompt.authenticate(info) }
    }
  }

  private fun deleteKeysInternal(keyId: String) {
    val store = keyStore
    for (alias in listOf(signAlias(keyId), encAlias(keyId))) {
      try {
        if (store.containsAlias(alias)) store.deleteEntry(alias)
      } catch (error: Throwable) {
        throw CodedException("KEYCHAIN_ERROR", "Could not delete controller key", error)
      }
    }
    preferences.edit().remove(marker(keyId)).apply()
  }

  private fun signAlias(keyId: String) = "ai.mebular.controller.$keyId.sign"
  private fun encAlias(keyId: String) = "ai.mebular.controller.$keyId.enc"
  private fun marker(keyId: String) = "$keyId.biometric"

  /** Android Keystore reports usage restrictions on the private key. */
  @Suppress("DEPRECATION")
  private fun isHardwareBacked(privateKey: PrivateKey): Boolean {
    return try {
      val factory = KeyFactory.getInstance(privateKey.algorithm, "AndroidKeyStore")
      val info = factory.getKeySpec(privateKey, KeyInfo::class.java) as KeyInfo
      info.isInsideSecureHardware
    } catch (_: Throwable) {
      true
    }
  }
}

internal object Base64Url {
  private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  fun encode(bytes: ByteArray): String {
    val out = StringBuilder()
    var i = 0
    while (i + 2 < bytes.size) {
      val n = ((bytes[i].toInt() and 0xff) shl 16) or
        ((bytes[i + 1].toInt() and 0xff) shl 8) or
        (bytes[i + 2].toInt() and 0xff)
      out.append(ALPHABET[(n shr 18) and 63])
      out.append(ALPHABET[(n shr 12) and 63])
      out.append(ALPHABET[(n shr 6) and 63])
      out.append(ALPHABET[n and 63])
      i += 3
    }
    when (bytes.size - i) {
      1 -> {
        val n = (bytes[i].toInt() and 0xff) shl 16
        out.append(ALPHABET[(n shr 18) and 63])
        out.append(ALPHABET[(n shr 12) and 63])
      }
      2 -> {
        val n = ((bytes[i].toInt() and 0xff) shl 16) or
          ((bytes[i + 1].toInt() and 0xff) shl 8)
        out.append(ALPHABET[(n shr 18) and 63])
        out.append(ALPHABET[(n shr 12) and 63])
        out.append(ALPHABET[(n shr 6) and 63])
      }
    }
    return out.toString()
  }

  fun decode(value: String): ByteArray {
    val clean = value.trimEnd('=')
    if (!clean.matches(Regex("^[A-Za-z0-9_-]*$"))) {
      throw CodedException("BAD_INPUT", "Invalid base64url input", null)
    }
    val out = ArrayList<Byte>(clean.length * 3 / 4)
    var buffer = 0
    var bits = 0
    for (character in clean) {
      val index = ALPHABET.indexOf(character)
      if (index < 0) throw CodedException("BAD_INPUT", "Invalid base64url input", null)
      buffer = (buffer shl 6) or index
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out.add(((buffer shr bits) and 0xff).toByte())
      }
    }
    return out.toByteArray()
  }
}

/** ASN.1 DER ECDSA -> raw 64-byte r||s, matching WebCrypto and the protocol. */
internal fun derToRaw(der: ByteArray): ByteArray {
  if (der.size < 8 || der[0] != 0x30.toByte()) {
    throw CodedException("SIGNATURE_FORMAT", "Unexpected signature encoding", null)
  }
  var index = 2
  if ((der[1].toInt() and 0x80) != 0) {
    index = 2 + (der[1].toInt() and 0x7f)
  }
  if (index + 2 > der.size || der[index] != 0x02.toByte()) {
    throw CodedException("SIGNATURE_FORMAT", "Missing r integer", null)
  }
  var length = der[index + 1].toInt()
  var r = der.copyOfRange(index + 2, index + 2 + length)
  index += 2 + length
  if (index + 2 > der.size || der[index] != 0x02.toByte()) {
    throw CodedException("SIGNATURE_FORMAT", "Missing s integer", null)
  }
  length = der[index + 1].toInt()
  var s = der.copyOfRange(index + 2, index + 2 + length)

  r = r.dropWhile { it == 0.toByte() }.toByteArray()
  s = s.dropWhile { it == 0.toByte() }.toByteArray()
  if (r.size > 32 || s.size > 32) {
    throw CodedException("SIGNATURE_FORMAT", "ECDSA component is too large", null)
  }
  return ByteArray(32 - r.size) + r + ByteArray(32 - s.size) + s
}
