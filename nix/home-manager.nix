{ config, lib, pkgs, ... }:

let
  cfg = config.services.discord-bot;
  tomlFormat = pkgs.formats.toml { };

  nonNull = attrs: lib.filterAttrs (_: v: v != null) attrs;

  guildToToml = g:
    nonNull ({
      id = g.id;
      name = g.name;
      policy = g.policy;
      member_mode = g.memberMode;
      delete_policy = g.deletePolicy;
      require_manager_confirmation = g.requireManagerConfirmation;
      auto_confirm_channels = g.autoConfirmChannels;
      allow_admin_opt_out = g.allowAdminOptOut;
      live_read_through = g.liveReadThrough;
      channels = g.channels;
      categories = if g.categories == [ ] then null else g.categories;
      include_bot_messages = g.includeBotMessages;
    });

  manifestAttrs = {
    schema = "discord-bot/v1";
    bot = nonNull {
      application_id = cfg.applicationId;
      bot_token_file = cfg.botTokenFile;
      bot_token_env = if cfg.botTokenFile == null then cfg.botTokenEnv else null;
      public_key_file = cfg.publicKeyFile;
      public_key_env = if cfg.publicKeyFile == null then cfg.publicKeyEnv else null;
      client_secret_file = cfg.clientSecretFile;
      client_secret_env = if cfg.clientSecretFile == null then cfg.clientSecretEnv else null;
      contact = cfg.contact;
      source_url = cfg.sourceUrl;
      privacy_url = cfg.privacyUrl;
      trial_days = cfg.trialDays;
      default_guild_policy = cfg.defaultGuildPolicy;
      default_delete_policy = cfg.defaultDeletePolicy;
    };
    storage = {
      path = cfg.storagePath;
      retention_days = cfg.retentionDays;
    };
    server = {
      listen = cfg.listen;
      public_url = cfg.publicUrl;
    };
    gateway = {
      enabled = cfg.gateway.enable;
      reconcile_on_connect = cfg.gateway.reconcileOnConnect;
      reconcile_history_limit = cfg.gateway.reconcileHistoryLimit;
      hourly_maintenance = cfg.gateway.hourlyMaintenance;
    };
    observation_push =
      if !cfg.observationPush.enable then null else nonNull {
        enabled = true;
        endpoint = cfg.observationPush.endpoint;
        token_file = cfg.observationPush.tokenFile;
        token_env = if cfg.observationPush.tokenFile == null then cfg.observationPush.tokenEnv else null;
        batch_size = cfg.observationPush.batchSize;
        poll_interval_ms = cfg.observationPush.pollIntervalMs;
      };
    guilds = map guildToToml cfg.guilds;
  };

  manifestFile = tomlFormat.generate "discord-bot.toml" (nonNull manifestAttrs);
in
{
  options.services.discord-bot = {
    enable = lib.mkEnableOption "unified Discord store, consent bot, API, and hosted MCP";

    package = lib.mkOption {
      type = lib.types.path;
      description = "Path to the cx-discord repository root containing src/bot/cli.ts.";
    };

    bunPackage = lib.mkOption {
      type = lib.types.package;
      default = pkgs.bun;
      description = "Bun runtime package.";
    };

    applicationId = lib.mkOption {
      type = lib.types.str;
      description = "Discord application ID snowflake.";
    };

    botTokenFile = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    botTokenEnv = lib.mkOption { type = lib.types.nullOr lib.types.str; default = "DISCORD_BOT_TOKEN"; };
    publicKeyFile = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    publicKeyEnv = lib.mkOption { type = lib.types.nullOr lib.types.str; default = "DISCORD_PUBLIC_KEY"; };
    clientSecretFile = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    clientSecretEnv = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    environmentFiles = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ ]; };

    contact = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    sourceUrl = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    privacyUrl = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    trialDays = lib.mkOption { type = lib.types.int; default = 0; };
    defaultGuildPolicy = lib.mkOption { type = lib.types.nullOr (lib.types.enum [ "shared" "open" "opt-out" ]); default = null; };
    defaultDeletePolicy = lib.mkOption { type = lib.types.nullOr (lib.types.enum [ "hide" "mark" "erase" ]); default = null; };

    storagePath = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.dataHome}/discord-bot/discord.db";
    };
    retentionDays = lib.mkOption { type = lib.types.int; default = 60; };

    listen = lib.mkOption { type = lib.types.str; default = "127.0.0.1:8787"; };
    publicUrl = lib.mkOption { type = lib.types.str; default = "http://127.0.0.1:8787"; };

    gateway = {
      enable = lib.mkOption { type = lib.types.bool; default = true; };
      reconcileOnConnect = lib.mkOption { type = lib.types.bool; default = true; };
      reconcileHistoryLimit = lib.mkOption { type = lib.types.int; default = 200; };
      hourlyMaintenance = lib.mkOption { type = lib.types.bool; default = true; };
    };

    observationPush = {
      enable = lib.mkEnableOption "durable observation push bridge to an external HTTP ingest endpoint";
      endpoint = lib.mkOption { type = lib.types.str; default = "http://127.0.0.1:8788/internal/observations"; };
      tokenFile = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
      tokenEnv = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
      batchSize = lib.mkOption { type = lib.types.int; default = 50; };
      pollIntervalMs = lib.mkOption { type = lib.types.int; default = 2000; };
    };

    guilds = lib.mkOption {
      default = [ ];
      type = lib.types.listOf (lib.types.submodule {
        options = {
          id = lib.mkOption { type = lib.types.str; };
          name = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
          policy = lib.mkOption { type = lib.types.enum [ "shared" "personal" "open" "opt-out" ]; default = "shared"; };
          memberMode = lib.mkOption { type = lib.types.nullOr (lib.types.enum [ "opt-in" "opt-out" "all" ]); default = null; };
          deletePolicy = lib.mkOption { type = lib.types.nullOr (lib.types.enum [ "hide" "mark" "erase" ]); default = null; };
          requireManagerConfirmation = lib.mkOption { type = lib.types.nullOr lib.types.bool; default = null; };
          autoConfirmChannels = lib.mkOption { type = lib.types.nullOr lib.types.bool; default = null; };
          allowAdminOptOut = lib.mkOption { type = lib.types.nullOr lib.types.bool; default = null; };
          liveReadThrough = lib.mkOption { type = lib.types.nullOr lib.types.bool; default = null; };
          channels = lib.mkOption { type = lib.types.either (lib.types.enum [ "all" ]) (lib.types.listOf lib.types.str); default = "all"; };
          categories = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ ]; };
          includeBotMessages = lib.mkOption { type = lib.types.nullOr lib.types.bool; default = null; };
        };
      });
    };

    extraPackages = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = [ ];
      description = "Optional extra binaries on PATH (e.g. ffmpeg for image transcoding).";
    };
  };

  config = lib.mkIf cfg.enable {
    xdg.configFile."discord-bot/bot.toml".source = manifestFile;

    systemd.user.services.discord-bot = {
      Unit = {
        Description = "Unified Discord store, consent bot, API, and hosted MCP";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        ExecStart = "${lib.getExe cfg.bunPackage} run ${cfg.package}/src/bot/cli.ts run --config ${config.xdg.configHome}/discord-bot/bot.toml";
        Environment = [
          "PATH=${lib.makeBinPath ([ cfg.bunPackage ] ++ cfg.extraPackages)}"
        ];
        EnvironmentFile = cfg.environmentFiles;
        Restart = "on-failure";
        RestartSec = 5;
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };
  };
}
