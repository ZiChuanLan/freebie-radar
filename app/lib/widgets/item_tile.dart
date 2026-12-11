import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';
import '../format.dart';
import '../models.dart';

/// 列表里的一行。
///
/// 信息密度按「标题两行 + 一行元信息」控制：未读用标题字重 + 左侧小圆点，
/// 收藏星与时间在右侧，语义徽标（免费 / 有条件）只占一个，不再堆四色药丸。
class ItemTile extends StatelessWidget {
  const ItemTile({
    super.key,
    required this.item,
    required this.read,
    required this.categoryLabel,
    required this.onTap,
    this.onToggleStar,
    this.now,
    this.showDivider = true,
  });

  final RadarItem item;
  final bool read;
  final String categoryLabel;
  final VoidCallback onTap;
  final VoidCallback? onToggleStar;
  final DateTime? now;

  /// 最后一行不画分隔线（分隔线左缩进 16，右到屏幕边缘）。
  final bool showDivider;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final meta = <String>[
      item.sourceId,
      if (categoryLabel.isNotEmpty) categoryLabel,
      if (item.kind != null) kindLabel(item.kind!),
      if (item.dupCount > 1) '${item.dupCount} 个来源',
    ];
    final badge = _badge(colors);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(AppSpace.lg, AppSpace.rowY, AppSpace.md, AppSpace.rowY),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (item.imageUrl != null) ...[
                  ClipRRect(
                    borderRadius: AppRadius.mdAll,
                    child: Image.network(
                      item.imageUrl!,
                      width: 56,
                      height: 56,
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) => _placeholderThumb(colors),
                    ),
                  ),
                  const SizedBox(width: AppSpace.md),
                ],
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          // 圆点与标题首行垂直居中：行高 21 - 点 6 ≈ 8。
                          Padding(
                            padding: const EdgeInsets.only(top: 8),
                            child: Container(
                              width: 6,
                              height: 6,
                              decoration: BoxDecoration(
                                color: read ? Colors.transparent : colors.accent,
                                shape: BoxShape.circle,
                              ),
                            ),
                          ),
                          const SizedBox(width: AppSpace.sm),
                          Expanded(
                            child: Text(
                              item.title.isEmpty ? '(无标题)' : item.title,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: read
                                  ? AppType.rowTitleRead.copyWith(color: colors.ink500)
                                  : AppType.rowTitle.copyWith(color: colors.ink950),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: AppSpace.xs),
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              meta.join(' · '),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: AppType.meta.copyWith(color: colors.ink400),
                            ),
                          ),
                          if (badge != null) ...[const SizedBox(width: AppSpace.sm), badge],
                          const SizedBox(width: AppSpace.sm),
                          Text(
                            formatTime(item.displayTime, now: now),
                            style: AppType.micro.copyWith(color: colors.ink400, fontFeatures: AppType.tabular),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: AppSpace.xs),
                _star(colors),
              ],
            ),
          ),
        ),
        if (showDivider) Divider(height: 1, thickness: 1, indent: AppSpace.lg, color: colors.line),
      ],
    );
  }

  /// 星标热区 44×44（图标 24），和列表行左内边距一起保证「手指够得着」。
  Widget _star(AppColors colors) {
    return SizedBox(
      width: 44,
      height: 44,
      child: Tooltip(
        message: item.starred ? '取消收藏' : '收藏',
        child: InkResponse(
          onTap: onToggleStar,
          radius: 22,
          child: Icon(
            item.starred ? Icons.star : Icons.star_border,
            size: 24,
            color: item.starred ? colors.accent : colors.ink300,
          ),
        ),
      ),
    );
  }

  /// 语义徽标最多一个：免费 > 有条件 > 抽奖。
  /// padding 6/2 是组件内部度量（和 6px 状态点一样），不占间距刻度。
  Widget? _badge(AppColors colors) {
    if (item.isFree) return _badgePill('免费', colors.deal, colors.dealSoft);
    return switch (item.obtain) {
      'conditional' => _badgePill('有条件', colors.code, colors.codeSoft),
      'lottery' => _badgePill('抽奖', colors.code, colors.codeSoft),
      _ => null,
    };
  }

  Widget _badgePill(String text, Color foreground, Color background) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(color: background, borderRadius: AppRadius.smAll),
      child: Text(text, style: AppType.micro.copyWith(color: foreground)),
    );
  }

  Widget _placeholderThumb(AppColors colors) {
    return Container(
      width: 56,
      height: 56,
      color: colors.surfaceSubtle,
      child: Icon(Icons.image_not_supported_outlined, size: 20, color: colors.ink300),
    );
  }
}

/// 内容形态的中文名。词表在 /api/taxonomy 里，这里只做兜底（taxonomy 拿不到时视图仍可用）。
String kindLabel(String key) {
  return switch (key) {
    'freebie' => '白嫖福利',
    'deal' => '特价好价',
    'opensource' => '开源项目',
    'news' => '重要新闻',
    'info' => '行业资讯',
    _ => key,
  };
}
