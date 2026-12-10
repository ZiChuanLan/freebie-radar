import 'dart:convert';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:radar/api.dart';
import 'package:radar/app_state.dart';
import 'package:radar/auth_links.dart';
import 'package:radar/pages/login_page.dart';
import 'package:radar/storage.dart';

import 'support/fake_api.dart';
import 'support/fake_links.dart';

/// 宿主页：登录页是 push 出来的（第 2 条路由），登录成功后才 pop 得回去。
class _Host extends StatelessWidget {
  const _Host({this.links, this.openUrl});

  final AuthLinkSource? links;
  final Future<bool> Function(Uri uri)? openUrl;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Center(
        child: Builder(
          builder: (inner) => TextButton(
            onPressed: () => Navigator.of(inner).push<bool>(
              MaterialPageRoute(builder: (_) => LoginPage(links: links, openUrl: openUrl)),
            ),
            child: const Text('打开登录页'),
          ),
        ),
      ),
    );
  }
}

/// 打开登录页，返回建好的 AppState 与「浏览器被打开过的地址」记录。
Future<(AppState, List<Uri>)> pumpLogin(
  WidgetTester tester,
  FakeRadarApi api, {
  AuthLinkSource? links,
  bool browserOpens = true,
}) async {
  final opened = <Uri>[];
  final state = AppState(
    prefs: LocalPrefs(MemoryKeyValueStore()),
    baseUrl: 'http://radar.test',
    apiFactory: (_, _) => api,
    sessionFactory: (_) => MemorySessionCookieStore(),
    // PKCE verifier 在测试里放内存，不碰 flutter_secure_storage 的平台通道
    verifierFactory: (_) => MemoryPkceVerifierStore(),
  );
  await state.start();
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: _Host(
          links: links,
          openUrl: (uri) async {
            opened.add(uri);
            return browserOpens;
          },
        ),
      ),
    ),
  );
  await tester.tap(find.text('打开登录页'));
  await tester.pumpAndSettle();
  return (state, opened);
}

void main() {
  testWidgets('登录页：第三方入口只在站点配置了才出现，账号密码一直在', (tester) async {
    final api = FakeRadarApi()..oauthConfigured = true..githubConfigured = true;
    await pumpLogin(tester, api);

    expect(find.text('用 LINUX DO 登录'), findsOneWidget);
    expect(find.text('用 GitHub 登录'), findsOneWidget);
    expect(find.byType(TextField), findsNWidgets(2));
    expect(find.widgetWithText(FilledButton, '登录'), findsOneWidget);
  });

  testWidgets('没配第三方登录：不显示走不通的入口，并说明改用账号密码', (tester) async {
    final api = FakeRadarApi(); // 默认两个都没开
    await pumpLogin(tester, api);

    expect(find.text('用 LINUX DO 登录'), findsNothing);
    expect(find.text('用 GitHub 登录'), findsNothing);
    expect(find.textContaining('没有开启第三方登录'), findsOneWidget);
  });

  testWidgets('点 LINUX DO：系统浏览器打开 app=1 的入口，回调后换成会话并返回', (tester) async {
    final api = FakeRadarApi()..oauthConfigured = true;
    final links = FakeAuthLinkSource([
      Uri.parse('radar://auth/callback?code=one-time-code&provider=linuxdo'),
    ]);
    final (state, opened) = await pumpLogin(tester, api, links: links);

    await tester.tap(find.text('用 LINUX DO 登录'));
    await tester.pump();
    final openedUrl = opened.single;
    expect(openedUrl.path, '/api/auth/linuxdo/login');
    expect(openedUrl.queryParameters['app'], '1');
    // PKCE：challenge 必须是 43 字符的 base64url，服务端才收
    final challenge = openedUrl.queryParameters['challenge'] ?? '';
    expect(challenge, matches(RegExp(r'^[A-Za-z0-9_-]{43}$')));
    // 在等浏览器：页面上有明确的状态，不是静默无反应
    expect(find.textContaining('正在等浏览器'), findsOneWidget);

    // 浏览器把 deep link 交回 App：登录页取一次、换会话、pop 回上一页
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();

    expect(api.exchangedCodes, ['one-time-code']);
    // 兑换时交回的 verifier 与开浏览器时那个 challenge 必须是一对，
    // 否则服务端（PKCE 校验）会拒，这里在客户端就把这层关系钉住
    final sentChallenge = base64Url
        .encode(sha256.convert(utf8.encode(api.exchangedVerifiers.single)).bytes)
        .replaceAll('=', '');
    expect(sentChallenge, challenge);
    expect(state.isLoggedIn, isTrue);
    expect(find.text('用 LINUX DO 登录'), findsNothing, reason: '登录成功后登录页应该关掉了');
  });

  testWidgets('回调带 error：把服务端的拒绝翻译成具体原因', (tester) async {
    final api = FakeRadarApi()
      ..oauthConfigured = true
      ..minTrustLevel = 2;
    final links = FakeAuthLinkSource([Uri.parse('radar://auth/callback?error=login-trust')]);
    final (_, _) = await pumpLogin(tester, api, links: links);

    await tester.tap(find.text('用 LINUX DO 登录'));
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();

    expect(api.exchangedCodes, isEmpty, reason: '没有 code 就不该去换会话');
    expect(find.textContaining('信任等级不够'), findsOneWidget);
    expect(find.textContaining('2 级'), findsOneWidget);
    expect(find.textContaining('正在等浏览器'), findsNothing, reason: '不能一直转圈');
  });

  testWidgets('回到 App 却没有回调：提示已取消，并允许重试', (tester) async {
    final api = FakeRadarApi()..oauthConfigured = true;
    final links = FakeAuthLinkSource(); // 永远没有链接
    await pumpLogin(tester, api, links: links);

    await tester.tap(find.text('用 LINUX DO 登录'));
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    // 轮询 5 次 × 200ms，把时间推过去
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();

    expect(find.textContaining('已取消第三方登录'), findsOneWidget);
    expect(find.text('用 LINUX DO 登录'), findsOneWidget, reason: '入口要能再点一次');
  });

  testWidgets('换会话失败：显示服务端原文，不停在空白等待态', (tester) async {
    final api = FakeRadarApi()..oauthConfigured = true;
    final links = FakeAuthLinkSource([Uri.parse('radar://auth/callback?code=expired&provider=linuxdo')]);
    final (state, _) = await pumpLogin(tester, api, links: links);

    await tester.tap(find.text('用 LINUX DO 登录'));
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();

    expect(api.exchangedCodes, ['expired']);
    expect(state.isLoggedIn, isFalse);
    expect(find.textContaining('登录凭证已过期'), findsOneWidget);
    expect(find.textContaining('正在等浏览器'), findsNothing);
  });

  testWidgets('打不开浏览器：直接说清楚，不让用户干等', (tester) async {
    final api = FakeRadarApi()..oauthConfigured = true;
    await pumpLogin(tester, api, browserOpens: false, links: FakeAuthLinkSource());

    await tester.tap(find.text('用 LINUX DO 登录'));
    await tester.pumpAndSettle();

    expect(find.textContaining('打不开浏览器'), findsOneWidget);
    expect(find.textContaining('正在等浏览器'), findsNothing);
  });
}
