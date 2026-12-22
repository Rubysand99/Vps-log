package com.ruby.vpslog

import android.content.Context
import org.json.JSONObject
import java.net.URL
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/** Mã kết nối dạng vpslog://host:cổng/token/vân-tay-chứng-chỉ */
data class Config(val address: String, val token: String, val fingerprint: String) {
    companion object {
        private val FORMAT = Regex("vpslog://([^/\\s]+:\\d+)/([0-9a-f]+)/([0-9a-f]{64})")

        fun parse(code: String): Config? =
            FORMAT.find(code.trim())?.destructured?.let { (a, t, f) -> Config(a, t, f) }

        fun prefs(context: Context) = context.getSharedPreferences("vpslog", Context.MODE_PRIVATE)

        fun load(context: Context): Config? = parse(prefs(context).getString("code", "") ?: "")
    }
}

class Api(private val config: Config) {
    // Chỉ tin đúng chứng chỉ của VPS đã ghép nối
    private val socketFactory = SSLContext.getInstance("TLS").apply {
        init(null, arrayOf(object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
                throw CertificateException()

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val hash = MessageDigest.getInstance("SHA-256").digest(chain[0].encoded)
                    .joinToString("") { "%02x".format(it) }
                if (hash != config.fingerprint) throw CertificateException("Sai chứng chỉ")
            }

            override fun getAcceptedIssuers() = arrayOf<X509Certificate>()
        }), null)
    }.socketFactory

    fun request(path: String, method: String = "GET"): JSONObject {
        val connection = URL("https://${config.address}$path").openConnection() as HttpsURLConnection
        try {
            connection.sslSocketFactory = socketFactory
            connection.setHostnameVerifier { _, _ -> true } // đã ghim chứng chỉ ở trên
            connection.requestMethod = method
            connection.connectTimeout = 10_000
            connection.readTimeout = 40_000
            connection.setRequestProperty("Authorization", "Bearer ${config.token}")
            val ok = connection.responseCode == 200
            val stream = if (ok) connection.inputStream else connection.errorStream
            val body = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (!ok) error("Lỗi ${connection.responseCode}: $body")
            return JSONObject(body)
        } finally {
            connection.disconnect()
        }
    }
}
