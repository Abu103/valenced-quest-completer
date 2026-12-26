@file:JvmName("DesktopIdentityPlugin")

package dev.zane.badgecompleter

import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import org.luckypray.dexkit.query.FindMethod
import org.luckypray.dexkit.result.MethodData
import org.luckypray.dexkit.wrap.DexMethod
import java.lang.reflect.Method

/**
 * Lets requests that already carry the Windows desktop User-Agent pass
 * Discord's native User-Agent interceptor untouched. Every other request
 * keeps the normal Discord-Android identity.
 *
 * Discord 358 repackages OkHttp (okhttp3.* classes are renamed, so matching
 * by class name or by both "User-Agent" and "Discord-Android" strings in one
 * method finds nothing). Instead, collect every method that references the
 * "User-Agent" string and keep only the ones with the interceptor shape:
 * one interface parameter (the chain) whose proceed method takes a request
 * and returns the same type the candidate returns. That shape is stable
 * across repackaging and renames.
 */
private const val DESKTOP_UA_PREFIX =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/"

private const val LOG_TAG = "Badge desktop identity"

private class ChainShape(
    val requestGetter: Method,
    val proceed: Method,
    val headersOf: (Any) -> Any?,
    val headerGetter: Method,
)

private fun isAppType(type: Class<*>): Boolean =
    type.name.startsWith("java.") || type.name.startsWith("kotlin.")

private fun stringGetterOf(type: Class<*>): Method? =
    type.methods.firstOrNull {
        it.parameterCount == 1 &&
            it.parameterTypes[0] == String::class.java &&
            it.returnType == String::class.java
    }?.apply { isAccessible = true }

private fun chainShapeOf(method: Method): ChainShape? {
    if (method.name == "<init>" || method.name == "<clinit>") return null
    if (method.parameterCount != 1) return null
    val chainClass = method.parameterTypes[0]
    if (!chainClass.isInterface) return null

    val proceed = chainClass.methods.firstOrNull {
        it.parameterCount == 1 && it.returnType == method.returnType
    } ?: return null
    val requestClass = proceed.parameterTypes[0]
    val requestGetter = chainClass.methods.firstOrNull {
        it.parameterCount == 0 && it.returnType == requestClass
    } ?: return null

    // Headers may be read straight off the request (OkHttp Request.header)
    // or through a headers field/getter holding a Headers-like type.
    stringGetterOf(requestClass)?.let { direct ->
        return ChainShape(requestGetter, proceed, { it }, direct)
    }
    var type: Class<*>? = requestClass
    while (type != null && type != Any::class.java) {
        for (field in type.declaredFields) {
            val fieldType = field.type
            if (isAppType(fieldType)) continue
            val getter = stringGetterOf(fieldType) ?: continue
            field.isAccessible = true
            return ChainShape(requestGetter, proceed, { req -> field.get(req) }, getter)
        }
        for (candidate in type.methods) {
            if (candidate.parameterCount != 0) continue
            val fieldType = candidate.returnType
            if (isAppType(fieldType)) continue
            val getter = stringGetterOf(fieldType) ?: continue
            candidate.isAccessible = true
            return ChainShape(requestGetter, proceed, { req -> candidate.invoke(req) }, getter)
        }
        type = type.superclass
    }
    return null
}

@Suppress("UNUSED")
val desktopIdentityPlugin = plugin {
    var hookHandles = mutableListOf<XC_MethodHook.Unhook>()
    var status = "unhooked: plugin not started"

    start {
        try {
            val loader = dexFinder.classLoader
            val candidates = dexFinder.findValue<List<MethodData>, List<Method>>(
                "ua-interceptor-candidates-v1",
                { methods -> methods.joinToString("\n") { it.descriptor } },
                { encoded ->
                    if (encoded.isBlank()) {
                        emptyList()
                    } else {
                        encoded.lineSequence()
                            .map { DexMethod(it).getMethodInstance(loader).apply { isAccessible = true } }
                            .toList()
                    }
                },
            ) {
                findMethod(FindMethod().apply { matcher { usingStrings("User-Agent") } })
            } ?: emptyList()

            val interceptors = candidates
                .distinctBy { it.toGenericString() }
                .mapNotNull { method -> chainShapeOf(method)?.let { method to it } }
                .toMutableList()

            // Older Discord builds named the interceptor directly.
            if (interceptors.isEmpty()) {
                val legacy = runCatching {
                    val clazz = loader.loadClass(
                        "com.discord.client_info.ClientUserAgent\$DiscordUserAgentInterceptor"
                    )
                    val chainClass = loader.loadClass("okhttp3.Interceptor\$Chain")
                    clazz.getDeclaredMethod("intercept", chainClass).apply { isAccessible = true }
                }.getOrNull()
                if (legacy != null) {
                    chainShapeOf(legacy)?.let { interceptors += legacy to it }
                }
            }

            for ((method, shape) in interceptors) {
                hookHandles += XposedBridge.hookMethod(
                    method,
                    object : XC_MethodHook() {
                        override fun beforeHookedMethod(param: MethodHookParam) {
                            try {
                                val chain = param.args.getOrNull(0) ?: return
                                val request = shape.requestGetter.invoke(chain) ?: return
                                val headers = shape.headersOf(request) ?: return
                                val userAgent =
                                    shape.headerGetter.invoke(headers, "User-Agent") as? String ?: return
                                if (userAgent.startsWith(DESKTOP_UA_PREFIX)) {
                                    param.result = shape.proceed.invoke(chain, request)
                                }
                            } catch (_: Throwable) {
                                /* leave the request to Discord's normal interceptor */
                            }
                        }
                    }
                )
                log.i("$LOG_TAG active: ${method.declaringClass.name}.${method.name}")
            }

            status = if (hookHandles.isNotEmpty()) {
                "hooked"
            } else {
                "unhooked: User-Agent interceptor not found (${candidates.size} UA methods checked)"
            }
            if (hookHandles.isEmpty()) log.w("$LOG_TAG: $status")
        } catch (t: Throwable) {
            status = "unhooked: ${t.message ?: t.javaClass.simpleName}"
            log.w("$LOG_TAG unavailable: $status")
        }

        registerNativeMethod("${manifest.id}.desktopIdentity") { _ -> status }
    }

    stop {
        hookHandles.forEach { runCatching { it.unhook() } }
        hookHandles = mutableListOf()
        status = "unhooked: plugin stopped"
        log.i("$LOG_TAG stopped")
    }
}
