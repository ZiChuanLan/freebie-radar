import 'package:flutter/services.dart';

import 'api.dart';
import 'app_config.dart';

/// 第三方登录（LINUX DO / GitHub）的 deep link 契约。
///
/// 服务端 `src/server/auth.ts` 的 `appAuthDeepLink()` 造出这个地址：
///   - 成功 `radar://auth/callback?code=<一次性交接码>&provider=linuxdo|github`
///   - 失败 `radar://auth/callback?error=<login-trust|login-failed|...>`
///
/// 三处必须逐字一致：这里、`android/app/src/main/AndroidManifest.xml` 的 intent-filter、
/// 服务端那个函数。改 scheme 等于让已发布的 App 收不到回调。
const String authCallbackScheme = 'radar';
const String authCallbackHost = 'auth';
const String authCallbackPath = '/callback';

/// 在系统浏览器里打开的授权入口。
///
/// `app=1` 让服务端把「这次是 App 发起的」写进签名 state Cookie，
/// 回调页据此跳回 deep link 而不是网页锚点——所以这个参数不能省。
String buildThirdPartyLoginUrl(String baseUrl, String provider) {
  final base = AppConfig.normalize(baseUrl);
  return '$base/api/auth/$provider/login?app=1';
}

/// 回调地址的解析结果：要么带 code（成功），要么带 error（失败）。
class AuthCallback {
  const AuthCallback({this.code, this.error, this.provider});

  final String? code;
  final String? error;
  final String? provider;

  bool get hasCode => code != null && code!.isNotEmpty;
}

/// 不是本站的登录回调就返回 null。
///
/// App 注册了 `radar://` 这个 scheme，别的链接也可能打进来，不能见链接就当登录结果。
AuthCallback? parseAuthCallback(Uri uri) {
  if (uri.scheme != authCallbackScheme) return null;
  if (uri.host != authCallbackHost) return null;
  if (uri.path != authCallbackPath) return null;
  final code = uri.queryParameters['code'];
  final error = uri.queryParameters['error'];
  return AuthCallback(
    code: code == null || code.isEmpty ? null : code,
    error: error == null || error.isEmpty ? null : error,
    provider: uri.queryParameters['provider'],
  );
}

/// 服务端回调页给的错误锚点 → 用户能看懂的话。
///
/// 这些锚点是 `src/server/auth.ts` 里 `frontendRedirect` / `loginFailure` 传的那几个字符串；
/// 客户端只做翻译，不猜原因（信任等级、名额、封禁都只有服务端知道）。
String describeAuthError(String error, {int minTrustLevel = 0}) {
  switch (error) {
    case 'login-trust':
      return minTrustLevel > 0
          ? 'LINUX DO 信任等级不够：本站要求 $minTrustLevel 级以上。'
          : 'LINUX DO 信任等级不够，本站拒绝了这次登录。';
    case 'login-inactive':
      return 'LINUX DO 账号处于未激活状态，无法登录。';
    case 'login-silenced':
      return 'LINUX DO 账号已被禁言，无法登录。';
    case 'login-banned':
      return '这个账号已被站点停用，请联系站长。';
    case 'login-disabled':
      return '站点当前已关闭登录。';
    case 'login-unconfigured':
      return '站点没有配置这个登录方式：只能改用账号密码登录。';
    case 'login-state-mismatch':
      return '授权状态校验失败（可能开了两个授权窗口），请重新登录。';
    case 'register-closed':
      return '站点已停止新用户注册：请用已有账号登录。';
    case 'quota-full':
      return '站点注册名额已满：等站长加名额，或换已有账号登录。';
    case 'invite-required':
      return '本站开启了邀请码注册：先在网站上用邀请码完成注册，再回 App 登录。';
    case 'invite-invalid':
      return '邀请码无效或已被用完：先在网站上完成注册，再回 App 登录。';
    case 'login-failed':
      return '授权没有完成（浏览器里可能点了取消，或回调地址没配对）。';
    default:
      return '登录没有完成：$error';
  }
}

/// deep link 的来源。抽成接口是为了 widget 测试能喂假链接、不碰平台通道。
abstract class AuthLinkSource {
  /// 取走并清空待处理的回调地址（同一条链接不会被处理两次）。
  Future<Uri?> takePending();
}

/// Android 侧由 `MainActivity` 记下 `radar://auth/...`，Dart 这边取一次清一次。
///
/// 刻意不引 `app_links` / `uni_links` 插件：只需要「取一次回调」这一个动作，
/// 而本机的 Gradle/AGP 工具链对插件升级很敏感（见 app/README.md 的构建环境注意）。
class PlatformAuthLinkSource implements AuthLinkSource {
  const PlatformAuthLinkSource();

  static const MethodChannel _channel = MethodChannel('top.zichuanlan.radar/auth_links');

  @override
  Future<Uri?> takePending() async {
    try {
      final raw = await _channel.invokeMethod<String>('takePendingLink');
      if (raw == null || raw.isEmpty) return null;
      return Uri.tryParse(raw);
    } on MissingPluginException {
      // 非 Android 平台或测试环境没有这个通道：当作没有回调
      return null;
    } on PlatformException catch (error) {
      throw ApiFailure('读取登录回调失败：${error.message ?? error.code}');
    }
  }
}
