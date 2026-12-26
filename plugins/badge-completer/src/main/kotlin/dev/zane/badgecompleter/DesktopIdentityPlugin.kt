@file:JvmName("DesktopIdentityPlugin")

package dev.zane.badgecompleter

import app.valenced.Logger
import app.valenced.plugins.plugin
import app.valenced.xposed.api.DexFinder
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
 * Discord 358 repackages OkHttp (okhttp3.* classes are renamed), and DexKit
 * lookups at plugin start may see no host dexes yet, so candidates come from
 * a ladder: direct reflective lookup of the known interceptor classes,
 * then DexKit string scans. Only interceptor-shaped methods are hooked:
 * one interface parameter (the chain) whose proceed method takes a request
 * and returns the same type the candidate returns. That shape is stable
 * across repackaging and renames. Installation retries on every status
 * query until it succeeds.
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

private fun structural(methods: List<Method>): List<Pair<Method, ChainShape>> =
    methods.mapNotNull { method -> chainShapeOf(method)?.let { method to it } }

private fun dexkitCandidates(
    finder: DexFinder,
    loader: ClassLoader,
    key: String,
    eq: Boolean,
): List<Method>? {
    val find = FindMethod().apply {
        matcher {
            if (eq) usingEqStrings("User-Agent") else usingStrings("User-Agent")
        }
    }
    return finder.findValue<List<MethodData>, List<Method>>(
        key,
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
    ) { findMethod(find) }
}

private fun directCandidates(loader: ClassLoader): List<Pair<Method, ChainShape>> {
    val out = mutableListOf<Pair<Method, ChainShape>>()
    val names = listOf(
        "com.discord.nativeapp.modules.y8",
        "com.discord.client_info.ClientUserAgent\$DiscordUserAgentInterceptor",
    )
    for (name in names) {
        val clazz = runCatching { loader.loadClass(name) }.getOrNull() ?: continue
        val methods = runCatching { clazz.declaredMethods.toList() }.getOrDefault(emptyList())
        for (method in methods) {
            method.isAccessible = true
            chainShapeOf(method)?.let { out += method to it }
        }
    }
    return out
}

private class InstallOutcome(
    val handles: List<XC_MethodHook.Unhook>,
    val status: String,
)

private fun installInterceptors(finder: DexFinder, logger: Logger): InstallOutcome {
    val loader = finder.classLoader
    val found = mutableListOf<Pair<Method, ChainShape>>()
    val seen = mutableSetOf<String>()
    fun addAll(list: List<Pair<Method, ChainShape>>) {
        for (pair in list) {
            if (seen.add(pair.first.toGenericString())) found += pair
        }
    }

    addAll(directCandidates(loader))

    var dexkitStrings: List<Method>? = null
    var dexkitEq: List<Method>? = null
    if (found.isEmpty()) {
        dexkitStrings = dexkitCandidates(finder, loader, "ua-interceptor-candidates-v1", eq = false)
        addAll(structural(dexkitStrings ?: emptyList()))
    }
    if (found.isEmpty()) {
        dexkitEq = dexkitCandidates(finder, loader, "ua-interceptor-candidates-eq-v1", eq = true)
        addAll(structural(dexkitEq ?: emptyList()))
    }

    val handles = mutableListOf<XC_MethodHook.Unhook>()
    for ((method, shape) in found) {
        handles += XposedBridge.hookMethod(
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
        logger.i("$LOG_TAG active: ${method.declaringClass.name}.${method.name}")
    }

    val status = if (handles.isNotEmpty()) {
        "hooked"
    } else {
        "unhooked: interceptor not found (dexkit=${dexkitStrings?.size ?: -1}/${dexkitEq?.size ?: -1})"
    }
    if (handles.isEmpty()) logger.w("$LOG_TAG: $status")
    return InstallOutcome(handles, status)
}

@Suppress("UNUSED")
val desktopIdentityPlugin = plugin {
    var hookHandles = mutableListOf<XC_MethodHook.Unhook>()
    var status = "unhooked: plugin not started"
    var stopped = false
    val installLock = Any()

    start {
        try {
            synchronized(installLock) {
                val outcome = installInterceptors(dexFinder, log)
                hookHandles = outcome.handles.toMutableList()
                status = outcome.status
            }
        } catch (t: Throwable) {
            status = "unhooked: ${t.message ?: t.javaClass.simpleName}"
            log.w("$LOG_TAG unavailable: $status")
        }

        registerNativeMethod("${manifest.id}.desktopIdentity") { _ ->
            synchronized(installLock) {
                if (!stopped && hookHandles.isEmpty()) {
                    runCatching {
                        val outcome = installInterceptors(dexFinder, log)
                        hookHandles = outcome.handles.toMutableList()
                        status = outcome.status
                    }
                }
            }
            status
        }
    }

    stop {
        stopped = true
        synchronized(installLock) {
            hookHandles.forEach { runCatching { it.unhook() } }
            hookHandles = mutableListOf()
        }
        status = "unhooked: plugin stopped"
        log.i("$LOG_TAG stopped")
    }
}
