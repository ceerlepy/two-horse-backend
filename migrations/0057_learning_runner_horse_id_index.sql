-- "Son yarışlar" is now rebuilt from our own tables (src/form/local-history.ts):
-- tracked runs are looked up by TJK horse id, and archive jockey ids are
-- turned into names through tracked runs. Without these indexes each race
-- screen would scan the whole table.
CREATE INDEX IF NOT EXISTS idx_learning_runner_horse_id
  ON learning_runner_features(horse_id, race_date);

CREATE INDEX IF NOT EXISTS idx_learning_runner_jockey_id
  ON learning_runner_features(jockey_id);
