@file:JvmName("DesktopIdentityPlugin")

package dev.zane.badgecompleter

import app.valenced.plugins.plugin
import app.valenced.xposed.api.registerNativeMethod
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.lang.reflect.Method

/**
 * Lets requests that already carry the Windows desktop User-Agent pass
 * Discord's native User-Agent interceptor untouched. Every other request
 * keeps the normal Discord-Android identity.
 */
private const val DESKTOP_UA_PREFIX =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/"

@Suppress("UNUSED")
val desktopIdentityPlugin = plugin {
    var hookHandle: XC_MethodHook.Unhook? = null
    var status = "unhooked: plugin not started"

    start {
        try {
            val loader = dexFinder.classLoader
            val found = dexFinder.findMethod {
                matcher {
                    usingStrings("User-Agent", "Discord-Android")
                    paramTypes("okhttp3.Interceptor\$Chain")
                    returnType("okhttp3.Response")
                }
            } ?: runCatching {
                val clazz = loader.loadClass(
                    "com.discord.client_info.ClientUserAgent\$DiscordUserAgentInterceptor"
                )
                val chainClass = loader.loadClass("okhttp3.Interceptor\$Chain")
                clazz.getDeclaredMethod("intercept", chainClass).apply {
                    isAccessible = true
                }
            }.getOrNull()
            if (found == null) {
                status = "unhooked: User-Agent interceptor not found"
                log.w("Badge desktop identity: $status")
            } else {
                val intercept: Method = found
                val chainClass = intercept.parameterTypes[0]
                val proceed = chainClass.methods.firstOrNull { it.parameterCount == 1 }
                    ?: throw IllegalStateException("Chain.proceed not found")
                val requestClass = proceed.parameterTypes[0]
                val requestGetter = chainClass.methods.firstOrNull {
                    it.parameterCount == 0 && it.returnType == requestClass
                } ?: throw IllegalStateException("Chain.request not found")
                val headerGetters = requestClass.methods.filter {
                    it.parameterCount == 1 &&
                        it.parameterTypes[0] == String::class.java &&
                        it.returnType == String::class.java
                }
                val headerGetter = headerGetters.firstOrNull { it.name == "header" }
                    ?: headerGetters.firstOrNull()
                    ?: throw IllegalStateException("Request.header not found")

                hookHandle = XposedBridge.hookMethod(
                    intercept,
                    object : XC_MethodHook() {
                        override fun beforeHookedMethod(param: MethodHookParam) {
                            try {
                                val chain = param.args.getOrNull(0) ?: return
                                val request = requestGetter.invoke(chain) ?: return
                                val userAgent = headerGetter.invoke(request, "User-Agent") as? String
                                if (userAgent != null && userAgent.startsWith(DESKTOP_UA_PREFIX)) {
                                    param.result = proceed.invoke(chain, request)
                                }
                            } catch (_: Throwable) {
                                /* leave the request to Discord's normal interceptor */
                            }
                        }
                    }
                )
                status = "hooked"
                log.i("Badge desktop identity active: ${intercept.declaringClass.name}.${intercept.name}")
            }
        } catch (t: Throwable) {
            status = "unhooked: ${t.message ?: t.javaClass.simpleName}"
            log.w("Badge desktop identity unavailable: $status")
        }

        registerNativeMethod("${manifest.id}.desktopIdentity") { _ -> status }
    }

    stop {
        runCatching { hookHandle?.unhook() }
        hookHandle = null
        status = "unhooked: plugin stopped"
        log.i("Badge desktop identity stopped")
    }
}
