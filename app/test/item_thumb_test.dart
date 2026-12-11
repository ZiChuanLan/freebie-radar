import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:radar/design/tokens.dart';
import 'package:radar/models.dart';
import 'package:radar/theme.dart';
import 'package:radar/widgets/item_thumb.dart';
import 'package:radar/widgets/item_tile.dart';

/// 列表缩略图槽位：有图 / 无图 / 加载失败三种状态必须长得一样。
///
/// 之前是「有图才占位、没图直接左对齐、图挂了留一个浅灰框」，结果左边距不齐、
/// 看起来像图挂了一半。现在三种状态共用一个 48×48 的槽，无图与失败都渲染
/// [CategoryGlyph]，这里把「尺寸一致 / 行高一致 / 失败 == 无图」钉住。
void main() {
  final now = DateTime(2026, 12, 11, 10);

  group('缩略图槽位', () {
    testWidgets('有图与无图的行渲染高度一致，槽位都是 48×48', (tester) async {
      await _pumpTiles(tester, [
        _item(id: 1, imageUrl: 'https://radar.test/a.png'),
        _item(id: 2),
      ]);

      final tiles = find.byType(ItemTile);
      expect(tiles, findsNWidgets(2));
      expect(
        tester.getSize(tiles.at(0)).height,
        tester.getSize(tiles.at(1)).height,
        reason: '有没有图不该改变行高',
      );

      final thumbs = find.byType(ItemThumb);
      expect(thumbs, findsNWidgets(2));
      expect(tester.getSize(thumbs.at(0)), const Size(ItemThumb.size, ItemThumb.size));
      expect(tester.getSize(thumbs.at(1)), const Size(ItemThumb.size, ItemThumb.size));
    });

    testWidgets('有图的槽位里先渲染 Image（cover 裁切），尺寸同样是 48×48', (tester) async {
      await _pumpTiles(tester, [_item(id: 1, imageUrl: 'https://radar.test/a.png')]);

      // 第一帧还没走到网络失败：这时槽里是真正的图片部件。
      final image = find.descendant(of: find.byType(ItemThumb), matching: find.byType(Image));
      expect(image, findsOneWidget);
      expect(tester.getSize(image), const Size(ItemThumb.size, ItemThumb.size));
      final widget = tester.widget<Image>(image);
      expect(widget.fit, BoxFit.cover);
      expect(widget.alignment, Alignment.center);
    });

    testWidgets('无图与加载失败渲染同一个占位部件，尺寸与有图一致', (tester) async {
      await _pumpTiles(tester, [
        _item(id: 1),
        _item(id: 2, imageUrl: 'https://radar.test/missing.png'),
      ]);
      // 测试环境里所有网络图都会失败（测试用的 HttpClient 统一返回 400），
      // 但失败回调是真实的异步任务，要放它跑完再 pump 才会切到 errorBuilder。
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pumpAndSettle();

      final glyphs = find.byType(CategoryGlyph);
      expect(glyphs, findsNWidgets(2));
      for (var index = 0; index < 2; index += 1) {
        expect(
          tester.getSize(glyphs.at(index)),
          const Size(ItemThumb.size, ItemThumb.size),
          reason: '无图与失败必须和有图占同一块尺寸',
        );
      }

      // 失败那一行里渲染的正是无图用的同一个部件（不是另一套灰框），
      // 也不再出现「破图」图标。
      expect(
        find.descendant(of: find.byType(ItemThumb).at(1), matching: find.byType(CategoryGlyph)),
        findsOneWidget,
      );
      expect(find.byIcon(Icons.image_not_supported_outlined), findsNothing);
      expect(find.byType(ItemThumb), findsNWidgets(2));
    });

    testWidgets('深色下占位用深色淡底 + ink500 图标', (tester) async {
      await tester.pumpWidget(
        MaterialApp(
          theme: buildTheme(Brightness.dark),
          home: Scaffold(
            backgroundColor: AppColors.dark.surface,
            body: ItemTile(
              item: _item(id: 1, category: 'ai'),
              read: false,
              categoryLabel: 'AI 额度',
              onTap: () {},
              now: now,
            ),
          ),
        ),
      );

      final box = tester.widget<Container>(
        find.descendant(of: find.byType(CategoryGlyph), matching: find.byType(Container)).first,
      );
      final decoration = box.decoration! as BoxDecoration;
      expect(decoration.color, AppColors.dark.thumb);
      expect(decoration.color, isNot(AppColors.dark.surfaceSubtle));

      final icon = tester.widget<Icon>(find.byIcon(Icons.auto_awesome_outlined));
      expect(icon.color, AppColors.dark.ink500);
      expect(icon.size, 22);
    });
  });

  group('类别 → 图标', () {
    test('按 category key 映射，空值与未收录走兜底', () {
      expect(iconForCategory(category: 'game'), Icons.sports_esports_outlined);
      expect(iconForCategory(category: 'ai'), Icons.auto_awesome_outlined);
      expect(iconForCategory(category: 'software'), Icons.vpn_key_outlined);
      expect(iconForCategory(category: 'opensource'), Icons.code_outlined);
      expect(iconForCategory(category: 'vps'), Icons.dns_outlined);
      expect(iconForCategory(category: 'cloud'), Icons.cloud_outlined);
      expect(iconForCategory(category: 'hardware'), Icons.memory_outlined);
      expect(iconForCategory(category: 'domain'), Icons.language_outlined);
      expect(iconForCategory(category: 'dev'), Icons.terminal_outlined);
      expect(iconForCategory(category: 'security'), Icons.shield_outlined);
      expect(iconForCategory(category: 'design'), Icons.palette_outlined);
      expect(iconForCategory(category: 'media'), Icons.play_circle_outline);
      expect(iconForCategory(category: 'tech'), Icons.article_outlined);
      expect(iconForCategory(category: 'news'), Icons.article_outlined);
      expect(iconForCategory(category: 'goods'), Icons.redeem_outlined);
      expect(iconForCategory(category: 'trade'), Icons.swap_horiz_outlined);
      expect(iconForCategory(category: 'finance'), Icons.show_chart_outlined);
      expect(iconForCategory(category: 'stock'), Icons.show_chart_outlined);
      expect(iconForCategory(category: 'carpool'), Icons.directions_car_outlined);
      expect(iconForCategory(category: 'lottery'), Icons.casino_outlined);

      // category 缺失 / 空串 / 未收录：不抛，按 kind 或通用符号兜底。
      expect(iconForCategory(), fallbackCategoryIcon);
      expect(iconForCategory(category: ''), fallbackCategoryIcon);
      expect(iconForCategory(category: '   '), fallbackCategoryIcon);
      expect(iconForCategory(category: 'not-a-real-category'), fallbackCategoryIcon);
      expect(iconForCategory(category: 'not-a-real-category', kind: 'news'), Icons.article_outlined);
    });
  });
}

RadarItem _item({required int id, String? category = 'game', String? kind = 'freebie', String? imageUrl}) {
  return RadarItem(
    id: id,
    title: '农行「齐鼓农冬抢好礼」',
    sourceId: 'linuxdo-welfare',
    category: category,
    kind: kind,
    imageUrl: imageUrl,
    url: 'https://example.com/offer',
    summary: '限时领取。',
    publishedAt: DateTime(2026, 12, 11, 9, 30),
  );
}

Future<void> _pumpTiles(WidgetTester tester, List<RadarItem> items) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: buildTheme(Brightness.light),
      home: Scaffold(
        backgroundColor: AppColors.light.surface,
        body: ListView(
          children: [
            for (final item in items)
              ItemTile(
                item: item,
                read: false,
                categoryLabel: '游戏',
                onTap: () {},
                now: DateTime(2026, 12, 11, 10),
              ),
          ],
        ),
      ),
    ),
  );
  // 只 pump 一帧：这时网络图还没失败，能看到 Image 分支。
}
