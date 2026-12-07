-- Voice GIF on the web: settings, overlay link, uploaded GIFs and personal AI keys.
-- Runs in the SAME Supabase project as Realm Explorer (shared sign-in), after Realm Explorer's
-- schema.sql ... voice_control.sql. Safe to run more than once (SQL editor).
--
-- * Settings: one row per user (config jsonb). The OBS overlay reads them with a private
--   overlay key (/overlay?key=...), so OBS never signs in.
-- * Live state (talking / reaction) goes straight from the control page to the overlay over
--   Supabase Realtime broadcast on "voice-gif:<overlay_key>"; settings changes are pushed on the
--   same topic by a trigger.
-- * Personal AI keys (Groq, Claude, Gemini, NVIDIA) are write-only from the browser: only the
--   app's server functions (service role) can read them.
-- * Uploaded GIFs: Storage bucket "voice-gif-media", folder = your user id. Public read so OBS
--   can show them; only you can add or remove files in your folder.

-- ---------- settings ----------
create table if not exists public.voice_gif_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  overlay_key uuid not null unique default gen_random_uuid(),
  config jsonb not null default '{}'::jsonb,
  version bigint not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.voice_gif_settings enable row level security;

drop policy if exists "Users can read their own voice gif settings" on public.voice_gif_settings;
create policy "Users can read their own voice gif settings"
  on public.voice_gif_settings for select
  using (auth.uid() = user_id);

-- No insert/update/delete policies: writes go through the functions below.

-- Signed in: your settings and overlay key (creates the row on first use).
create or replace function public.voice_gif_load(p_rotate boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  s public.voice_gif_settings;
begin
  if uid is null then
    raise exception 'You must be signed in' using errcode = '42501';
  end if;
  insert into public.voice_gif_settings (user_id) values (uid) on conflict (user_id) do nothing;
  if p_rotate then
    update public.voice_gif_settings
      set overlay_key = gen_random_uuid(), version = version + 1, updated_at = now()
      where user_id = uid returning * into s;
  else
    select * into s from public.voice_gif_settings where user_id = uid;
  end if;
  return jsonb_build_object('config', s.config, 'overlayKey', s.overlay_key, 'version', s.version);
end;
$$;

-- Signed in: save your settings (max ~256 KB).
create or replace function public.voice_gif_save(p_config jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  s public.voice_gif_settings;
begin
  if uid is null then
    raise exception 'You must be signed in' using errcode = '42501';
  end if;
  if jsonb_typeof(p_config) is distinct from 'object' or length(p_config::text) > 262144 then
    raise exception 'Settings are not valid' using errcode = '22023';
  end if;
  insert into public.voice_gif_settings (user_id, config) values (uid, p_config)
    on conflict (user_id) do update
      set config = excluded.config, version = voice_gif_settings.version + 1, updated_at = now()
    returning * into s;
  return jsonb_build_object('version', s.version);
end;
$$;

-- Overlay (no sign-in): the settings for an overlay key. Never returns anything else.
create or replace function public.voice_gif_by_key(p_key uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('config', s.config, 'version', s.version)
    from public.voice_gif_settings s where s.overlay_key = p_key;
$$;

create or replace function public.voice_gif_broadcast()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform realtime.send(
    jsonb_build_object('config', new.config, 'version', new.version),
    'config',
    'voice-gif:' || new.overlay_key::text,
    false
  );
  if tg_op = 'UPDATE' and old.overlay_key <> new.overlay_key then
    perform realtime.send(jsonb_build_object('revoked', true), 'revoked',
      'voice-gif:' || old.overlay_key::text, false);
  end if;
  return new;
end;
$$;

drop trigger if exists on_voice_gif_settings_change on public.voice_gif_settings;
create trigger on_voice_gif_settings_change
  after insert or update on public.voice_gif_settings
  for each row execute function public.voice_gif_broadcast();

-- ---------- personal API keys (speech, AI, meme search) ----------
create table if not exists public.voice_gif_secrets (
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  api_key text not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);
-- Re-runnable: the allowed list grows over time (tenor/giphy added for memes).
alter table public.voice_gif_secrets drop constraint if exists voice_gif_secrets_provider_check;
alter table public.voice_gif_secrets add constraint voice_gif_secrets_provider_check
  check (provider in ('groq', 'anthropic', 'gemini', 'nvidia', 'tenor', 'giphy'));

alter table public.voice_gif_secrets enable row level security;
-- No policies at all: the browser can't read or write this table directly.

-- Signed in: save a key, or remove it with an empty string.
create or replace function public.voice_gif_set_secret(p_provider text, p_key text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'You must be signed in' using errcode = '42501';
  end if;
  if p_provider not in ('groq', 'anthropic', 'gemini', 'nvidia', 'tenor', 'giphy') then
    raise exception 'Unknown provider: %', p_provider using errcode = '22023';
  end if;
  if coalesce(btrim(p_key), '') = '' then
    delete from public.voice_gif_secrets where user_id = uid and provider = p_provider;
  elsif length(p_key) > 400 then
    raise exception 'Key is too long' using errcode = '22023';
  else
    insert into public.voice_gif_secrets (user_id, provider, api_key) values (uid, p_provider, btrim(p_key))
      on conflict (user_id, provider) do update set api_key = excluded.api_key, updated_at = now();
  end if;
  return public.voice_gif_secret_status();
end;
$$;

-- Signed in: which keys you saved, as "…abcd" (the key itself never comes back).
create or replace function public.voice_gif_secret_status()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_object_agg(provider, '…' || right(api_key, 4)), '{}'::jsonb)
    from public.voice_gif_secrets where user_id = auth.uid();
$$;

revoke all on function public.voice_gif_load(boolean) from public, anon;
grant execute on function public.voice_gif_load(boolean) to authenticated;
revoke all on function public.voice_gif_save(jsonb) from public, anon;
grant execute on function public.voice_gif_save(jsonb) to authenticated;
revoke all on function public.voice_gif_by_key(uuid) from public;
grant execute on function public.voice_gif_by_key(uuid) to anon, authenticated;
revoke all on function public.voice_gif_set_secret(text, text) from public, anon;
grant execute on function public.voice_gif_set_secret(text, text) to authenticated;
revoke all on function public.voice_gif_secret_status() from public, anon;
grant execute on function public.voice_gif_secret_status() to authenticated;

-- ---------- uploaded GIFs ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('voice-gif-media', 'voice-gif-media', true, 15728640,
        array['image/gif', 'image/png', 'image/jpeg', 'image/webp', 'video/webm', 'video/mp4'])
on conflict (id) do update
  set public = excluded.public, file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Voice GIF: list own media" on storage.objects;
create policy "Voice GIF: list own media" on storage.objects for select to authenticated
  using (bucket_id = 'voice-gif-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Voice GIF: upload own media" on storage.objects;
create policy "Voice GIF: upload own media" on storage.objects for insert to authenticated
  with check (bucket_id = 'voice-gif-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Voice GIF: replace own media" on storage.objects;
create policy "Voice GIF: replace own media" on storage.objects for update to authenticated
  using (bucket_id = 'voice-gif-media' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Voice GIF: delete own media" on storage.objects;
create policy "Voice GIF: delete own media" on storage.objects for delete to authenticated
  using (bucket_id = 'voice-gif-media' and (storage.foldername(name))[1] = auth.uid()::text);
