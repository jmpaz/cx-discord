{
  description = "Discord store, consent bot, HTTP API, hosted MCP server, and cx-runtime plugin";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs:
        let
          cx-discord = pkgs.writeShellApplication {
            name = "cx-discord";
            runtimeInputs = [ pkgs.bun pkgs.ffmpeg ];
            text = ''
              exec bun run ${self}/src/bot/cli.ts "$@"
            '';
          };
        in
        {
          default = cx-discord;
          inherit cx-discord;
          discord-bot = cx-discord;
        });

      homeManagerModules.default = ./nix/home-manager.nix;

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.bun pkgs.ffmpeg pkgs.typescript ];
        };
      });

      checks = forAllSystems (pkgs: {
        tests = pkgs.runCommand "cx-discord-tests" {
          src = self;
          nativeBuildInputs = [ pkgs.bun ];
        } ''
          cp -r $src ./work
          chmod -R u+w ./work
          cd ./work
          TMPDIR=/tmp bun test
          touch $out
        '';
      });
    };
}
