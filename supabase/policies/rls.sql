-- K-VERSE — Row Level Security policies for Supabase Postgres.
-- Apply after 0001_init.sql when the database is exposed through the Supabase Data API.
-- The K-VERSE application server uses the service role and enforces authorization in
-- server code as well; these policies are defense in depth for direct client access.

create or replace function public.kv_uid() returns uuid
language sql stable as $$ select auth.uid() $$;

create or replace function public.kv_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from user_roles
    where user_id = auth.uid() and role in ('super_admin','platform_admin')
  );
$$;

create or replace function public.kv_company_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select company_id from company_members
  where user_id = auth.uid() and status = 'active' and company_id is not null;
$$;

create or replace function public.kv_is_company_member(cid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from company_members
    where company_id = cid and user_id = auth.uid() and status = 'active'
  );
$$;

-- Enable RLS everywhere.
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- Identity: a user may read/update their own private rows; admins may read all.
create policy users_self_read on users for select using (id = kv_uid() or kv_is_admin());
create policy users_self_update on users for update using (id = kv_uid()) with check (id = kv_uid());

create policy profiles_public_read on profiles for select using (true);
create policy profiles_self_write on profiles for insert with check (user_id = kv_uid());
create policy profiles_self_update on profiles for update using (user_id = kv_uid()) with check (user_id = kv_uid());

create policy roles_self_read on user_roles for select using (user_id = kv_uid() or kv_is_admin());
create policy sessions_self_read on user_sessions for select using (user_id = kv_uid());
create policy auth_tokens_self_read on auth_tokens for select using (user_id = kv_uid());

-- Companies: public site data is readable when approved; management rows only for members/admins.
create policy companies_public_read on companies for select using (status = 'approved' or kv_is_company_member(id) or kv_is_admin());
create policy companies_member_update on companies for update using (kv_is_company_member(id) or kv_is_admin());
create policy companies_admin_write on companies for insert with check (kv_is_admin());

create policy applications_self_read on company_applications for select using (applicant_user_id = kv_uid() or kv_is_admin());
create policy applications_self_insert on company_applications for insert with check (applicant_user_id = kv_uid());
create policy applications_admin_update on company_applications for update using (kv_is_admin());

create policy company_members_read on company_members for select using (user_id = kv_uid() or kv_is_company_member(company_id) or kv_is_admin());
create policy company_members_manage on company_members for all using (kv_is_admin() or kv_is_company_member(company_id));

create policy company_permissions_read on company_permissions for select using (user_id = kv_uid() or kv_is_company_member(company_id) or kv_is_admin());
create policy company_permissions_manage on company_permissions for all using (kv_is_company_member(company_id) or kv_is_admin());
create policy company_invites_manage on company_invites for all using (kv_is_company_member(company_id) or kv_is_admin());

-- Public content tables: readable when published.
create policy artists_public_read on artists for select using (status = 'published' or kv_is_company_member(company_id) or kv_is_admin());
create policy artists_manage on artists for all using (kv_is_company_member(company_id) or kv_is_admin());
create policy groups_public_read on "groups" for select using (status = 'published' or kv_is_company_member(company_id) or kv_is_admin());
create policy groups_manage on "groups" for all using (kv_is_company_member(company_id) or kv_is_admin());
create policy group_members_public_read on group_members for select using (true);
create policy group_members_manage on group_members for all using (kv_is_admin() or exists (
  select 1 from "groups" g where g.id = group_members.group_id and kv_is_company_member(g.company_id)));

create policy releases_public_read on releases for select using (status = 'published' or kv_is_company_member(company_id) or kv_is_admin());
create policy releases_manage on releases for all using (kv_is_company_member(company_id) or kv_is_admin());
create policy release_tracks_public_read on release_tracks for select using (true);
create policy release_tracks_manage on release_tracks for all using (kv_is_admin() or exists (
  select 1 from releases r where r.id = release_tracks.release_id and kv_is_company_member(r.company_id)));

create policy announcements_public_read on announcements for select using (status = 'published' or kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));
create policy announcements_manage on announcements for all using (kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));

create policy news_public_read on news for select using (status = 'published' or kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));
create policy news_manage on news for all using (kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));

create policy events_public_read on events for select using (status = 'published' or kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));
create policy events_manage on events for all using (kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)));

-- Media: company media only for members; media blobs follow the parent row.
create policy media_read on media for select using (
  company_id is null and uploaded_by = kv_uid() or company_id is not null and (kv_is_company_member(company_id) or kv_is_admin()) or kv_is_admin()
);
create policy media_write on media for all using (
  kv_is_admin() or (company_id is not null and kv_is_company_member(company_id)) or (company_id is null and uploaded_by = kv_uid())
);
create policy media_blobs_read on media_blobs for select using (true);

-- Community: published posts are public, writes are restricted to the author.
create policy posts_public_read on community_posts for select using (status = 'published' or author_user_id = kv_uid() or kv_is_admin());
create policy posts_author_insert on community_posts for insert with check (author_user_id = kv_uid());
create policy posts_author_update on community_posts for update using (author_user_id = kv_uid() or kv_is_admin());
create policy posts_author_delete on community_posts for delete using (author_user_id = kv_uid() or kv_is_admin());

create policy post_media_public_read on post_media for select using (true);
create policy post_likes_public_read on post_likes for select using (true);
create policy post_likes_self_write on post_likes for all using (user_id = kv_uid() or kv_is_admin());
create policy post_comments_public_read on post_comments for select using (status = 'published' or user_id = kv_uid() or kv_is_admin());
create policy post_comments_self_write on post_comments for all using (user_id = kv_uid() or kv_is_admin());
create policy post_shares_public_read on post_shares for select using (true);
create policy post_shares_insert on post_shares for insert with check (user_id is null or user_id = kv_uid());
create policy post_reports_insert on post_reports for insert with check (reporter_user_id = kv_uid());
create policy post_reports_read on post_reports for select using (reporter_user_id = kv_uid() or kv_is_admin());
create policy post_reports_admin on post_reports for update using (kv_is_admin());

create policy follows_public_read on follows for select using (true);
create policy follows_self_write on follows for all using (follower_user_id = kv_uid());

create policy notifications_self on notifications for all using (user_id = kv_uid() or kv_is_admin());
create policy notification_prefs_self on notification_preferences for all using (user_id = kv_uid());
create policy pages_public_read on pages for select using (true);
create policy pages_admin_write on pages for all using (kv_is_admin());

create policy activity_logs_admin_read on activity_logs for select using (kv_is_admin());
create policy platform_settings_public_read on platform_settings for select using (true);
create policy platform_settings_admin_write on platform_settings for all using (kv_is_admin());
create policy scheduled_jobs_admin on scheduled_jobs for all using (kv_is_admin());
create policy job_runs_admin on job_runs for all using (kv_is_admin());

create policy engagement_tasks_admin on engagement_tasks for all using (kv_is_admin());
create policy engagement_logs_admin on engagement_logs for all using (kv_is_admin());

create policy products_public_read on products for select using (status = 'active' or kv_is_company_member(company_id) or kv_is_admin());
create policy products_manage on products for all using (kv_is_company_member(company_id) or kv_is_admin());
create policy orders_read on orders for select using (buyer_user_id = kv_uid() or kv_is_company_member(company_id) or kv_is_admin());
create policy orders_insert on orders for insert with check (buyer_user_id = kv_uid());
create policy order_items_read on order_items for select using (exists (
  select 1 from orders o where o.id = order_items.order_id and (o.buyer_user_id = kv_uid() or kv_is_company_member(o.company_id) or kv_is_admin())));
create policy order_items_insert on order_items for insert with check (exists (
  select 1 from orders o where o.id = order_items.order_id and o.buyer_user_id = kv_uid()));
create policy sales_read on sales for select using (kv_is_company_member(company_id) or kv_is_admin());

create policy view_events_insert on view_events for insert with check (true);
create policy view_events_read on view_events for select using (kv_is_admin() or exists (
  select 1 from companies c where c.id = view_events.entity_id and kv_is_company_member(c.id)));

-- Storage bucket policies (run in Supabase SQL editor after creating the private bucket).
-- insert into storage.buckets (id, name, public) values ('kverse-media','kverse-media', false) on conflict do nothing;
-- create policy "kverse media read" on storage.objects for select using (bucket_id = 'kverse-media');
-- create policy "kverse media write" on storage.objects for insert with check (bucket_id = 'kverse-media' and auth.uid() is not null);
-- create policy "kverse media delete" on storage.objects for delete using (bucket_id = 'kverse-media' and auth.uid() is not null);
