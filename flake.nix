{
  description = "Standalone nshm PDF document engine (PDFium) for nsh apps";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    nsh = {
      url = "github:js0ny/nsh.nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      nsh,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f system nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (
        system: pkgs:
        let
          isLinux = pkgs.stdenv.hostPlatform.isLinux;
          nshPkg = nsh.packages.${system}.default;
          linuxRuntimeLibs = nshPkg.buildInputs ++ nshPkg.runtimeDependencies;
        in
        {
          default = pkgs.mkShell {
            packages =
              with pkgs;
              [
                cargo
                rustc
                rustfmt
                clippy
                pkg-config
              ]
              ++ lib.optional isLinux nshPkg;

            buildInputs = pkgs.lib.optionals isLinux nshPkg.buildInputs;

            PDFIUM_DYNAMIC_LIB_PATH = "${pkgs.pdfium}/lib";

            shellHook = pkgs.lib.optionalString isLinux ''
              # Expose GTK4/GL/Vulkan/Wayland libs from nsh.nix for locally compiled nshm hosts.
              export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath linuxRuntimeLibs}:/run/opengl-driver/lib''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
            '';
          };
        }
      );
    };
}
