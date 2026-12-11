package top.zichuanlan.radar

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * 原生层只承担两件事：
 *
 * 1. 把 `radar://auth/callback?...` 这个 deep link 交给 Dart；
 * 2. 「新条目提醒」：起停前台服务（PushService.kt）、发通知、把通知点击带回 Dart。
 *
 * 为什么不引 app_links / flutter_local_notifications：只需要「取一次、取完清掉」这一个动作，
 * 本机的 Gradle/AGP 工具链又对插件升级很敏感（见 app/README.md「构建环境注意」）。
 * Dart 侧对应 lib/auth_links.dart 与 lib/push_notifications.dart。
 */
class MainActivity : FlutterActivity() {
    private var pendingLink: String? = null
    private var pendingItemId: Int? = null
    private var pushChannel: MethodChannel? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        capture(intent)
        captureItem(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        capture(intent)
        captureItem(intent)
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, AUTH_CHANNEL)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "takePendingLink" -> {
                        val link = pendingLink
                        pendingLink = null
                        // 同时清掉 Activity 的 Intent data：Activity 被系统重建（旋转、进程回收后恢复）
                        // 会重新走 onCreate 再读一次同一个链接，那就成了一条回调用两次。
                        intent?.data = null
                        result.success(link)
                    }
                    else -> result.notImplemented()
                }
            }

        val push = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, PUSH_CHANNEL)
        pushChannel = push
        PushService.onStateChanged = { running -> push.invokeMethod("serviceState", running) }
        PushService.onDisabledByUser = { push.invokeMethod("disabledByUser", true) }
        push.setMethodCallHandler { call, result ->
            when (call.method) {
                "start" -> {
                    requestNotificationPermission()
                    PushService.start(this)
                    result.success(true)
                }
                "stop" -> {
                    PushService.stop(this)
                    result.success(null)
                }
                "isRunning" -> result.success(PushService.running)
                "notify" -> {
                    val id = call.argument<Int>("id") ?: 0
                    val title = call.argument<String>("title") ?: ""
                    val body = call.argument<String>("body") ?: ""
                    if (id > 0) PushService.postItemNotification(this, id, title, body)
                    result.success(null)
                }
                // 冷启动时通知点击发生在 Flutter 建好之前：先存着，Dart 启动时取一次
                "takePendingItemId" -> {
                    val id = pendingItemId
                    pendingItemId = null
                    result.success(id)
                }
                // 常驻通知上点过「关闭提醒」：App 不在前台时收不到回调，这里兜底
                "takeDisabledByUser" -> {
                    val disabled = PushService.disabledByUser
                    PushService.disabledByUser = false
                    result.success(disabled)
                }
                else -> result.notImplemented()
            }
        }
    }

    override fun onDestroy() {
        pushChannel = null
        PushService.onStateChanged = null
        PushService.onDisabledByUser = null
        super.onDestroy()
    }

    private fun capture(intent: Intent?) {
        val data: Uri = intent?.data ?: return
        if (data.scheme == "radar" && data.host == "auth") pendingLink = data.toString()
    }

    /** 通知点击：App 还活着就直接交给 Dart；冷启动则留给 takePendingItemId。 */
    private fun captureItem(intent: Intent?) {
        val id = intent?.getIntExtra(PushService.EXTRA_ITEM_ID, 0) ?: 0
        if (id <= 0) return
        intent?.removeExtra(PushService.EXTRA_ITEM_ID)
        val channel = pushChannel
        if (channel != null) {
            channel.invokeMethod("openItem", id)
        } else {
            pendingItemId = id
        }
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
    }

    companion object {
        private const val AUTH_CHANNEL = "top.zichuanlan.radar/auth_links"
        private const val PUSH_CHANNEL = "top.zichuanlan.radar/push"
        private const val REQUEST_NOTIFICATIONS = 4101
    }
}
