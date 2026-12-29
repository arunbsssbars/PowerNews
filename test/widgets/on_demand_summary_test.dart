import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';
import 'package:power_news/models/news_article.dart';
import 'package:power_news/providers/news_provider.dart';
import 'package:power_news/screens/article_detail_screen.dart';
import 'package:power_news/services/api_service.dart';
import 'package:power_news/services/database_service.dart';
import 'package:power_news/theme/app_theme.dart';

class _FakeApiService extends ApiService {
  int summaryCalls = 0;
  int contentCalls = 0;
  String? summaryToReturn;
  Map<String, String>? contentToReturn;

  @override
  Future<bool> checkAndSelectHost() async => false;

  @override
  Future<List<NewsArticle>> getNews({
    String? category,
    String? player,
    String? state,
    String? city,
    String? discom,
    String? search,
    String? sort,
    int page = 1,
    int limit = 15,
  }) async =>
      [];

  @override
  Future<String?> fetchArticleAiSummary({
    required String id,
    required String title,
    String? snippet,
    String? category,
    String? player,
    String? state,
    String? discom,
    String? url,
  }) async {
    summaryCalls++;
    return summaryToReturn;
  }

  @override
  Future<Map<String, String>?> fetchArticleFullContent(String url, [String? articleId]) async {
    contentCalls++;
    return contentToReturn;
  }
}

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

  final unsummarizedArticle = NewsArticle(
    id: 'telangana-dc-1',
    title: 'Telangana adopts open-ended policy for power supply to data center',
    summary: 'Telangana adopts open-ended policy for power supply to data center',
    url: 'https://example.com/telangana-dc-power',
    source: 'The Hindu',
    publishedAt: DateTime.now().subtract(const Duration(hours: 1)),
    categories: const ['policy'],
    state: 'Telangana',
    isAiGenerated: false,
  );

  testWidgets('Opening unsummarized notification article generates and displays AI brief on demand',
      (WidgetTester tester) async {
    final fakeApi = _FakeApiService()
      ..summaryToReturn =
          'Telangana has introduced a dedicated open-access power supply framework enabling hyperscale data centers to procure 100% renewable and grid electricity via flexible banking and wheeling charges across state utilities.';

    final provider = await tester.runAsync(() async {
      final p = NewsProvider(apiService: fakeApi);
      await Future.delayed(const Duration(milliseconds: 50));
      return p;
    });
    addTearDown(() => provider!.dispose());

    await tester.pumpWidget(
      ChangeNotifierProvider<NewsProvider>.value(
        value: provider!,
        child: MaterialApp(
          theme: AppTheme.lightTheme,
          home: ArticleDetailScreen(
            articles: [unsummarizedArticle],
            initialIndex: 0,
          ),
        ),
      ),
    );

    // Post-frame callback schedules on-demand summary generation
    await tester.pump();
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 50)));
    await tester.pump();

    expect(tester.takeException(), isNull);
    expect(fakeApi.summaryCalls, greaterThanOrEqualTo(1));
    expect(
      find.textContaining('hyperscale data centers'),
      findsOneWidget,
    );
    expect(find.text('EXECUTIVE INTELLIGENCE IN PROCESS'), findsNothing);
  });

  testWidgets('When AI summary and scraping fail, shows Retry and Read Full Story instead of infinite placeholder',
      (WidgetTester tester) async {
    final fakeApi = _FakeApiService()
      ..summaryToReturn = null
      ..contentToReturn = null;

    final provider = await tester.runAsync(() async {
      final p = NewsProvider(apiService: fakeApi);
      await Future.delayed(const Duration(milliseconds: 50));
      return p;
    });
    addTearDown(() => provider!.dispose());

    await tester.pumpWidget(
      ChangeNotifierProvider<NewsProvider>.value(
        value: provider!,
        child: MaterialApp(
          theme: AppTheme.lightTheme,
          home: ArticleDetailScreen(
            articles: [unsummarizedArticle],
            initialIndex: 0,
          ),
        ),
      ),
    );

    await tester.pump();
    await tester.runAsync(() => Future.delayed(const Duration(milliseconds: 50)));
    await tester.pump();

    expect(tester.takeException(), isNull);
    expect(find.text('PUBLISHER DISPATCH AVAILABLE'), findsOneWidget);
    expect(find.text('Retry Summary'), findsOneWidget);
    expect(find.text('Read Full Story'), findsOneWidget);
  });
}
