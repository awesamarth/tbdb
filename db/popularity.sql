-- Rank works by Open Library reader activity and keep the top :top_n.
-- Score weights: finished reads and ratings count most, want-to-read least.
truncate stg_popular;

insert into stg_popular (ol_key, want_to_read, reading, read, ratings_count, ratings_avg, score)
with log as (
  select replace(work_key, '/works/', '') as ol_key,
         count(*) filter (where shelf = 'Want to Read')      as want_to_read,
         count(*) filter (where shelf = 'Currently Reading') as reading,
         count(*) filter (where shelf = 'Already Read')      as read
  from stg_reading_log
  group by 1
),
rt as (
  select replace(work_key, '/works/', '') as ol_key,
         count(*) as ratings_count,
         avg(rating)::real as ratings_avg
  from stg_ratings
  group by 1
),
merged as (
  select coalesce(log.ol_key, rt.ol_key) as ol_key,
         coalesce(log.want_to_read, 0) as want_to_read,
         coalesce(log.reading, 0)      as reading,
         coalesce(log.read, 0)         as read,
         coalesce(rt.ratings_count, 0) as ratings_count,
         rt.ratings_avg
  from log full join rt using (ol_key)
)
select ol_key, want_to_read, reading, read, ratings_count, ratings_avg,
       (read * 3 + reading * 2 + want_to_read + ratings_count * 2)::real as score
from merged
order by score desc
limit :top_n;
