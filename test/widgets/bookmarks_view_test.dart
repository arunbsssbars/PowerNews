import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:power_news/models/news_article.dart';
import 'package:power_news/providers/news_provider.dart';
import 'package:power_news/screens/bookmarks_view.dart';
import 'package:power_news/services/database_service.dart';
import 'package:power_news/theme/app_theme.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
  });

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    final db = await DatabaseService().database;
    await db.delete('articles');
  });

  tearDown(() async {
    await DatabaseService().close();
  });

  final sampleArticle = NewsArticle(
    id: 'saved-art-1',
    title: 'POWERGRID commissions 765 kV transmission corridor in Rajasthan',
    summary:
        'POWERGRID has commissioned a 765 kV inter-state transmission line in Rajasthan to evacuate 2,500 MW of solar power across the northern grid.',
    url: 'https://powerline.net.in/powergrid-765kv',
    source: 'Power Line Magazine',
    publishedAt: DateTime.now().subtract(const Duration(hours: 2)),
    categories: const ['transmission'],
    player: 'POWERGRID',
    state: 'Rajasthan',
  );

  testWidgets('BookmarksView shows empty state initially, lists saved article when toggled, and removes on unbookmark',
      (WidgetTester tester) async {
    final provider = await tester.runAsync(() async {
      final p = NewsProvider();
      await Future.delayed(const Duration(milliseconds: 50));
      return p;
    });
    addTearDown(() => provider!.dispose());

    await tester.pumpWidget(
      ChangeNotifierProvider<NewsProvider>.value(
        value: provider!,
        child: MaterialApp(
          theme: AppTheme.lightTheme,
          home: const Scaffold(body: BookmarksView()),
        ),
      ),
    );
    await tester.pump();

    expect(find.text('No Saved Articles'), findsOneWidget);
    expect(tester.takeException(), isNull);

    // Save an article inside runAsync so sqflite_ffi isolate completes cleanly
    await tester.runAsync(() => provider.toggleBookmark(sampleArticle));
    await tester.pump();

    expect(tester.takeException(), isNull);
    expect(find.text('No Saved Articles'), findsNothing);
    expect(find.text('Saved Grid Intelligence'), findsOneWidget);
    expect(find.text('1 Article'), findsOneWidget);
    expect(find.text(sampleArticle.title), findsOneWidget);

    // Unbookmark directly from ExecutiveCardView inside BookmarksView
    await tester.runAsync(() => provider.toggleBookmark(sampleArticle));
    await tester.pump();

    expect(tester.takeException(), isNull);
    expect(find.text('No Saved Articles'), findsOneWidget);
  });

  const viewports = <String, Size>{
    'Compact Mobile (320x568)': Size(320, 568),
    'Standard Mobile (393x852)': Size(393, 852),
    'Large Mobile (412x915)': Size(412, 915),
    'Tablet Portrait (800x1280)': Size(800, 1280),
    'Desktop Landscape (1280x800)': Size(1280, 800),
  };

  for (final entry in viewports.entries) {
    testWidgets('BookmarksView with saved article renders without overflow on ${entry.key} at 1.0x and 1.5x',
        (WidgetTester tester) async {
      tester.view.physicalSize = entry.value;
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() => tester.view.resetPhysicalSize());

      final provider = await tester.runAsync(() async {
        final p = NewsProvider();
        await Future.delayed(const Duration(milliseconds: 100));
        await p.toggleBookmark(sampleArticle);
        return p;
      });
      addTearDown(() => provider!.dispose());

      for (final scale in [1.0, 1.5]) {
        await tester.pumpWidget(
          ChangeNotifierProvider<NewsProvider>.value(
            value: provider!,
            child: MaterialApp(
              theme: AppTheme.lightTheme,
              home: MediaQuery(
                data: MediaQueryData(
                  size: entry.value,
                  textScaler: TextScaler.linear(scale),
                ),
                child: const Scaffold(body: BookmarksView()),
              ),
            ),
          ),
        );
        await tester.pump();
        expect(tester.takeException(), isNull,
            reason: 'Expected zero overflow/crash on ${entry.key} at scale $scale');
        expect(find.text(sampleArticle.title), findsOneWidget);
      }
    });
  }
}
