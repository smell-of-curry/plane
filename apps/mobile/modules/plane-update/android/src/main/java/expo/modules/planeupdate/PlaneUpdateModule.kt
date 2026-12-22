// Copyright (c) 2023-present Plane Software, Inc. and contributors
// SPDX-License-Identifier: AGPL-3.0-only
package expo.modules.planeupdate

import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.security.MessageDigest

class PlaneUpdateModule : Module() {
  private val context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("PlaneUpdate")

    AsyncFunction("identity") {
      identity(context.packageName)
    }

    AsyncFunction("inspectApk") { path: String ->
      inspectApk(cacheFile(path))
    }

    AsyncFunction("sha256") { path: String ->
      sha256(cacheFile(path))
    }

    AsyncFunction("canInstall") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.packageManager.canRequestPackageInstalls()
      else true
    }

    AsyncFunction("openInstallSettings") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
          data = Uri.parse("package:" + context.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
      }
    }

    AsyncFunction("install") { path: String ->
      val file = cacheFile(path)
      val uri = FileProvider.getUriForFile(context, context.packageName + ".planeupdate.fileprovider", file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
    }
  }

  private fun cacheFile(path: String): File {
    val cleaned = path.removePrefix("file://")
    val file = File(cleaned).canonicalFile
    val root = File(context.cacheDir, "plane-update").canonicalFile
    if (!file.path.startsWith(root.path + File.separator) || !file.isFile) {
      throw IllegalArgumentException("Update file is outside the private cache.")
    }
    return file
  }

  private fun identity(packageName: String): Map<String, Any> {
    val flags = signingFlags()
    val info = context.packageManager.getPackageInfo(packageName, flags)
    return mapOf(
      "packageName" to packageName,
      "versionCode" to versionCode(info),
      "versionName" to (info.versionName ?: ""),
      "signingCertSha256" to certSha256(info),
    )
  }

  private fun inspectApk(file: File): Map<String, Any> {
    val flags = signingFlags()
    val info = context.packageManager.getPackageArchiveInfo(file.path, flags)
      ?: throw IllegalArgumentException("The download is not an Android package.")
    info.applicationInfo?.sourceDir = file.path
    info.applicationInfo?.publicSourceDir = file.path
    return mapOf(
      "packageName" to (info.packageName ?: ""),
      "versionCode" to versionCode(info),
      "versionName" to (info.versionName ?: ""),
      "signingCertSha256" to certSha256(info),
    )
  }

  private fun signingFlags(): Int {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) PackageManager.GET_SIGNING_CERTIFICATES
    else PackageManager.GET_SIGNATURES
  }

  private fun versionCode(info: android.content.pm.PackageInfo): Int {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode.toInt()
    else @Suppress("DEPRECATION") info.versionCode
  }

  private fun certSha256(info: android.content.pm.PackageInfo): String {
    val signature = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      info.signingInfo?.apkContentsSigners?.firstOrNull()
    } else {
      @Suppress("DEPRECATION") info.signatures?.firstOrNull()
    } ?: throw IllegalArgumentException("The package has no signing certificate.")
    return hex(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray()))
  }

  private fun sha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        digest.update(buffer, 0, read)
      }
    }
    return hex(digest.digest())
  }

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }
}
