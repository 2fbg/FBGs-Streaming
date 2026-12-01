package com.example.player

import android.net.Uri
import android.os.SystemClock
import java.util.concurrent.ConcurrentHashMap

/**
 * Ordenação, saúde e política de retry das fontes de reprodução.
 *
 * Diagnóstico da v3.0.5 (ses_aeb3a1f23a3e4196): o host primário falhava em toda abertura
 * (ERROR_CODE_IO_NETWORK_CONNECTION_FAILED / PARSING_CONTAINER_UNSUPPORTED) e o player ainda
 * repetia o mesmo endereço 3 vezes e esperava 15 s de buffering antes de cair para a fonte
 * alternativa — ~16 s de tela preta por play. Aqui:
 *  - o host que falhou fica marcado por 10 min e o próximo play começa pela fonte saudável;
 *  - host degradado espera menos (6 s) antes do fallback;
 *  - erros que não mudam com nova tentativa (contêiner/codec/4xx) vão direto para o fallback.
 */
internal object PlaybackSourceFallback {

    private const val FAILURE_WINDOW_MS = 10L * 60L * 1000L
    private const val DEGRADED_AFTER_FAILURES = 1

    const val DEFAULT_BUFFERING_TIMEOUT_MS = 15_000L
    const val DEGRADED_BUFFERING_TIMEOUT_MS = 6_000L

    private class Health(
        var failures: Int = 0,
        var lastFailureMonoMs: Long = 0L,
        var lastSuccessMonoMs: Long = 0L
    )

    private val healthByHost = ConcurrentHashMap<String, Health>()

    fun hostOf(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return ""
        return runCatching { Uri.parse(trimmed).host?.lowercase().orEmpty() }.getOrDefault("")
    }

    fun markFailure(rawUrl: String, nowMonoMs: Long = SystemClock.elapsedRealtime()) {
        val host = hostOf(rawUrl)
        if (host.isEmpty()) return
        healthByHost.computeIfAbsent(host) { Health() }.apply {
            failures += 1
            lastFailureMonoMs = nowMonoMs
        }
    }

    fun markSuccess(rawUrl: String, nowMonoMs: Long = SystemClock.elapsedRealtime()) {
        val host = hostOf(rawUrl)
        if (host.isEmpty()) return
        healthByHost.computeIfAbsent(host) { Health() }.apply {
            failures = 0
            lastSuccessMonoMs = nowMonoMs
        }
    }

    fun isDegraded(rawUrl: String, nowMonoMs: Long = SystemClock.elapsedRealtime()): Boolean {
        val host = hostOf(rawUrl)
        if (host.isEmpty()) return false
        val entry = healthByHost[host] ?: return false
        if (entry.failures < DEGRADED_AFTER_FAILURES) return false
        return nowMonoMs - entry.lastFailureMonoMs <= FAILURE_WINDOW_MS
    }

    /** Primeira fonte sem falha recente; mantém a 0 quando todas estão degradadas. */
    fun preferredStartIndex(
        urls: List<String>,
        nowMonoMs: Long = SystemClock.elapsedRealtime()
    ): Int {
        if (urls.isEmpty()) return 0
        val healthy = urls.indexOfFirst { !isDegraded(it, nowMonoMs) }
        return if (healthy >= 0) healthy else 0
    }

    fun bufferingTimeoutMs(
        rawUrl: String,
        defaultMs: Long = DEFAULT_BUFFERING_TIMEOUT_MS,
        degradedMs: Long = DEGRADED_BUFFERING_TIMEOUT_MS
    ): Long = if (isDegraded(rawUrl)) degradedMs else defaultMs

    /**
     * Erros em que repetir a MESMA URL não muda o resultado: contêiner/codec não suportado,
     * DRM, parsing e respostas 4xx de rota/autorização (exceto timeout 408 e throttling 429).
     */
    fun isRetryable(errorCodeName: String, httpStatus: Int?): Boolean {
        val name = errorCodeName.uppercase()
        if (name.contains("PARSING")) return false
        if (name.contains("UNSUPPORTED")) return false
        if (name.contains("DECOD")) return false
        if (name.contains("DRM")) return false
        if (httpStatus != null && httpStatus in 400..499 && httpStatus != 408 && httpStatus != 425 && httpStatus != 429) {
            return false
        }
        return true
    }

    fun nextUntriedSource(sourceCount: Int, attemptedIndexes: Set<Int>): Int? =
        (0 until sourceCount).firstOrNull { it !in attemptedIndexes }

    internal fun resetForTesting() {
        healthByHost.clear()
    }
}
