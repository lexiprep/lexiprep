INSERT INTO feature_limits (slug, "window", max_count) VALUES ('reading-recap', 'day', 10)
ON CONFLICT (slug, "window") DO UPDATE SET max_count = EXCLUDED.max_count;
