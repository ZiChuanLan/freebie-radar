import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:radar/api.dart';
import 'package:radar/app_state.dart';
import 'package:radar/pages/push_settings_page.dart';
import 'package:radar/push_notifications.dart';
import 'package:radar/push_socket.dart';
import 'package:radar/storage.dart';

import 'support/fake_api.dart';

/// 推送设置页：三个控件（形态 / 分类 / 最低分）、两个按钮（试算 / 复制全站规则）、
/// 未登录禁用，以及 `notice` 帧只弹提示不跳详情。
///
/// 断言重点在**提交的 JSON 键名**：即时门槛必须叫 `instantScore`，写成 `minScore`
/// 服务端会当成未知字段静默丢掉（`minScore` 只存在于专题路由 `PushRoute`）。

class FakeSocket implements PushSocket {
  final StreamController<String> _frames = StreamController<String>.broadcast();
  final Completer<void> _closed = Completer<void>();

  @override
  Stream<String> get frames => _frames.stream;

  @override
  Future<void> get closed => _closed.future;

  @override
  void send(String data) {}

  @override
  Future<void> close() async {
    if (!_closed.isCompleted) _closed.complete();
    if (!_frames.isClosed) await _frames.close();
  }

  Future<void> emit(String frame) async {
    _frames.add(frame);
    // 不要在 testWidgets 的假时钟里 await 延时：这里只把帧塞进流，
    // 由调用方 tester.pump() 推进微任务，否则会挂到 10 分钟超时。
  }
}

/// 起一个真 AppState（含 taxonomy 与登录态），把页面挂在它下面。
Future<AppState> pumpPage(
  WidgetTester tester,
  FakeRadarApi api, {
  NoopPushNotificationHost? host,
  List<FakeSocket>? sockets,
}) async {
  // 页面比手机屏更高：把测试画布放大，避免 ListView 的懒加载让下半屏（试算/复制按钮）
  // 根本没被 build 出来，断言就成了「找不到组件」而不是「逻辑不对」。
  tester.view.physicalSize = const Size(900, 2800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final state = AppState(
    prefs: LocalPrefs(MemoryKeyValueStore()),
    baseUrl: 'http://radar.test',
    apiFactory: (_, _) => api,
    sessionFactory: (_) => MemorySessionCookieStore('session-1'),
    pushHost: host ?? NoopPushNotificationHost(),
    pushSocketFactory: ({
      required String baseUrl,
      required SessionCookieStore session,
      required void Function(PushItem item) onItem,
    }) =>
        PushSocketClient(
      baseUrl: baseUrl,
      session: session,
      onItem: onItem,
      opener: (uri, headers) async {
        final socket = FakeSocket();
        sockets?.add(socket);
        return socket;
      },
      backoff: (_) => const Duration(milliseconds: 5),
    ),
  );
  await state.start();
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: const MaterialApp(home: PushSettingsPage()),
    ),
  );
  await tester.pumpAndSettle();
  return state;
}

/// SnackBar 里的原文（`showMessage` 用 [SelectableText]）。
List<String> snackTexts(WidgetTester tester) {
  final texts = <String>[];
  for (final bar in tester.widgetList<SnackBar>(find.byType(SnackBar))) {
    final content = bar.content;
    if (content is SelectableText) {
      final data = content.data;
      if (data != null) texts.add(data);
    } else if (content is Text) {
      final data = content.data;
      if (data != null) texts.add(data);
    }
  }
  return texts;
}

void main() {
  testWidgets('未登录：整页置灰、不发任何推送接口请求', (tester) async {
    final api = FakeRadarApi();
    await pumpPage(tester, api);

    expect(find.text('先登录再配置推送'), findsOneWidget);
    expect(api.pushGets, 0, reason: '未登录不该去撞 401');
    expect(api.pushPatches, isEmpty);
    expect(api.previewCalls, 0);

    final chips = tester.widgetList<FilterChip>(find.byType(FilterChip)).toList();
    expect(chips, isNotEmpty, reason: '形态与分类都要显示出来，只是不可点');
    expect(chips.every((chip) => chip.onSelected == null), isTrue);

    // 点按钮也不该发请求
    await tester.tap(find.text('全选'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('试算'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('复制全站规则'));
    await tester.pumpAndSettle();
    expect(api.pushPatches, isEmpty);
    expect(api.previewCalls, 0);
  });

  testWidgets('形态：全取消时提示「至少保留一种形态」且不提交', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    expect(api.pushGets, 1);
    // 假数据里只勾了「直接白嫖」，取消它就是「一种都不剩」
    await tester.tap(find.text('直接白嫖'));
    await tester.pumpAndSettle();

    expect(api.pushPatches, isEmpty, reason: '全取消不是合法设置，不能提交');
    expect(snackTexts(tester).any((text) => text.contains('至少保留一种形态')), isTrue);
  });

  testWidgets('形态：勾上抽奖后提交的是 obtainModes（六种形态都露出）', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    for (final label in ['抽奖', '试用/限时', '推广/广告']) {
      expect(find.text(label), findsOneWidget, reason: '不许藏起抽奖 / 试用 / 推广');
    }

    await tester.tap(find.text('抽奖'));
    await tester.pumpAndSettle();

    expect(api.pushPatches.single.keys, contains('obtainModes'));
    expect(api.pushPatches.single['obtainModes'], ['free', 'lottery']);
  });

  testWidgets('分类：全选后计数变成「已选 N / N」，全不选等于不限', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    expect(find.text('已选 0 / 2（不限）'), findsOneWidget);

    await tester.tap(find.text('全选'));
    await tester.pumpAndSettle();
    expect(find.text('已选 2 / 2'), findsOneWidget);
    expect(api.pushPatches.last['categories'], ['game', 'software']);

    await tester.tap(find.text('全不选'));
    await tester.pumpAndSettle();
    expect(find.text('已选 0 / 2（不限）'), findsOneWidget);
    expect(api.pushPatches.last['categories'], isEmpty, reason: '空数组在服务端是「不限」');
  });

  testWidgets('最低分：滑块提交的键是 instantScore，不是 minScore', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    expect(find.text('70 分'), findsOneWidget);

    final slider = tester.widget<Slider>(find.byType(Slider));
    slider.onChanged!(85);
    await tester.pump();
    slider.onChangeEnd!(85);
    await tester.pumpAndSettle();

    expect(api.pushPatches.last.keys, contains('instantScore'));
    expect(api.pushPatches.last.keys, isNot(contains('minScore')));
    expect(api.pushPatches.last['instantScore'], 85);
    expect(find.text('85 分'), findsOneWidget);
  });

  testWidgets('试算：命中数随最低分变化，且带「不等于一定推送」的口径说明', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    await tester.tap(find.text('试算'));
    await tester.pumpAndSettle();
    expect(api.previewCalls, 1);
    expect(find.text('按当前设置命中 7 条'), findsOneWidget);
    expect(find.textContaining('按规则命中算，不等于一定推送'), findsOneWidget);

    final slider = tester.widget<Slider>(find.byType(Slider));
    slider.onChanged!(85);
    await tester.pump();
    slider.onChangeEnd!(85);
    await tester.pumpAndSettle();

    expect(find.text('按当前设置命中 3 条'), findsOneWidget, reason: '改阈值后试算要跟着刷新');
    expect(api.previewCalls, 2);
  });

  testWidgets('复制全站规则：提交 copyFromGlobal + deliverVia，并按回包回填', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    await pumpPage(tester, api);

    await tester.tap(find.text('复制全站规则'));
    await tester.pumpAndSettle();

    expect(api.pushPatches.last, {'copyFromGlobal': true, 'deliverVia': 'app'});
    // 回填自服务端：全站 instantScore=88、categories 两项
    expect(find.text('88 分'), findsOneWidget);
    expect(find.text('已选 2 / 2'), findsOneWidget);
    final messages = snackTexts(tester).join('\n');
    expect(messages.contains('已复制全站规则'), isTrue);
    expect(messages.contains('这是拷贝，不是跟随'), isTrue, reason: '必须写明不是跟随');
  });

  testWidgets('首次开启：规则仍是出厂默认时带 copyFromGlobal，并起本机提醒', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    final host = NoopPushNotificationHost();
    final sockets = <FakeSocket>[];
    final state = await pumpPage(tester, api, host: host, sockets: sockets);

    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();

    final patch = api.pushPatches.single;
    expect(patch['deliverVia'], 'app');
    expect(patch['enabled'], true);
    expect(patch['copyFromGlobal'], true, reason: '首次开启不复制反而比网页少收');
    expect(state.pushAlertsEnabled, isTrue);
    expect(host.running, isTrue);
    expect(sockets, isNotEmpty, reason: '开启后要建长连接');
  });

  testWidgets('notice 帧：只弹一条提示，不当成条目、不触发打开详情', (tester) async {
    final api = FakeRadarApi()..loggedIn = true;
    final host = NoopPushNotificationHost();
    final sockets = <FakeSocket>[];
    final state = await pumpPage(tester, api, host: host, sockets: sockets);

    final opened = <int>[];
    state.pushOpenItems.listen(opened.add);

    await state.setPushAlertsEnabled(true);
    await tester.pumpAndSettle();
    expect(sockets, hasLength(1));

    await sockets.single.emit('{"type":"notice","text":"资源雷达测试消息","at":"2026-12-12T00:00:00.000Z"}');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));

    expect(snackTexts(tester).any((text) => text.contains('资源雷达测试消息')), isTrue);
    expect(opened, isEmpty, reason: 'notice 没有 id，不能触发打开条目');
    expect(host.notifications, isEmpty, reason: 'notice 不该变成系统通知');
  });
}
