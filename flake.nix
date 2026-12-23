{
  description = "Read-only MCP server for Slovenská sporiteľňa (George)";

  inputs.nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.xz";

  outputs = { self, nixpkgs }:
    let
      forAllSystems = f: nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ]
        (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: {
        default = pkgs.buildNpmPackage {
          pname = "george-mcp";
          version = "0.1.1";
          src = self;
          npmDeps = pkgs.importNpmLock { npmRoot = self; };
          npmConfigHook = pkgs.importNpmLock.npmConfigHook;
          doCheck = true;
          checkPhase = "npm test";
          installPhase = ''
            install -Dm644 dist/server.mjs $out/lib/server.mjs
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/george-mcp --add-flags $out/lib/server.mjs
          '';
          nativeBuildInputs = [ pkgs.makeWrapper ];
          meta.mainProgram = "george-mcp";
        };
      });
      devShells = forAllSystems (pkgs: { default = pkgs.mkShell { packages = [ pkgs.nodejs ]; }; });
      formatter = forAllSystems (pkgs: pkgs.nixpkgs-fmt);
      checks = forAllSystems (pkgs: { default = self.packages.${pkgs.stdenv.hostPlatform.system}.default; });
    };
}
