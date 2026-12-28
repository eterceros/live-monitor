/**
 * The environment a project's own commands (install, build, start, stop) get.
 *
 * The board runs with its owner's environment, API keys included, and a project
 * may be somebody else's. So its commands get only what a system and developer
 * tools need, by name; what the board and the recipe set goes on top. It is a list
 * of what passes and not of what looks secret: a key with a name nobody thought of
 * must stay out too. `passEnv` in the owner's own recipe names what else may pass.
 *
 * It is not a sandbox: these programs run as the owner and can read their files.
 *
 * Applied on the machine that runs the command, over that machine's environment
 * (`exec.js`, `machine.js`), so a runner's own variables stay out as well.
 *
 * @module appenv
 */

const PASSES = new RegExp(`^(${[
  // The system, its folders and its language.
  'path|pathext|system(root|drive)|windir|comspec|os|te?mp|tmpdir|home|homedrive|homepath|userprofile|allusersprofile|public',
  'user(name|domain|domain_roamingprofile)?|logname|computername|hostname|sessionname|shell|pwd|lang|language|lc_\\w+|tz|term|colorterm|(no|force)_color|ci',
  '(local)?appdata|program(data|files|files\\(x86\\)|w6432)|commonprogram\\w*(\\(x86\\))?|number_of_processors|processor_\\w+|driverdata|psmodulepath|msystem',
  'xdg_(runtime_dir|(config|cache|data|state)_home|(config|data)_dirs)|display|wayland_display|xauthority|dbus_session_bus_address|ld_library_path|dyld_(fallback_)?library_path|homebrew_(prefix|cellar|repository)',
  // The network: a proxy and the certificates of a company.
  '(https?|all|ftp|no)_proxy|ssl_cert_(file|dir)|node_extra_ca_certs|requests_ca_bundle|curl_ca_bundle|git_ssl_cainfo|pip_cert',
  'docker_(host|context|config|cert_path|tls_verify|api_version|buildkit)',
  // JavaScript.
  'node_(env|options|path)|npm_config_\\w+|nvm_(home|dir|symlink|bin|inc|nodejs_org_mirror)|fnm_(dir|multishell_path|arch|node_dist_mirror|version_file_strategy|resolve_engines|corepack_enabled|loglevel)|volta_home|n_prefix|pnpm_home|corepack_(home|enable_(auto_pin|strict|download_prompt|project_spec|network))|yarn_(cache_folder|global_folder)|bun_install|deno_(dir|install)',
  'playwright_(browsers_path|skip_browser_download)|puppeteer_(cache_dir|executable_path|skip_download)|chrome_(bin|path)|cypress_cache_folder|electron_cache',
  // Python, Ruby, PHP.
  'python|python(path|home|utf8|ioencoding|unbuffered|dontwritebytecode)|virtual_env|conda_(prefix|exe|default_env)|pyenv(_root|_home|_version)?|pip_(cache_dir|index_url|extra_index_url)|pipx_home|poetry_(home|cache_dir)|uv_(cache_dir|python|python_install_dir|index_url|default_index)',
  'gem_(home|path)|rbenv_root|bundle_(path|gemfile)|composer_(home|cache_dir)|phprc',
  // Java, Android, .NET, Go.
  '(java|jdk|jre|m2|maven|gradle|kotlin|android|android_sdk|android_ndk)_home|java_tool_options|(maven|gradle)_opts|gradle_user_home|android_sdk_root|android_user_home',
  'dotnet_(root|root\\(x86\\)|root_x64|cli_home|cli_telemetry_optout|nologo|environment)|aspnetcore_environment|nuget_packages|msbuild\\w*path',
  'go(path|root|bin|cache|modcache|proxy|private|noproxy|sumdb|nosumdb|flags|toolchain|os|arch)|cgo_enabled',
  // Version managers: where they are, nothing else of theirs.
  'asdf_(dir|data_dir|config_file|default_tool_versions_filename)|mise_(data|config|cache|state|shims|installs)_dir|sdkman_(dir|candidates_dir)',
  // Rust and C.
  'cargo_(home|target_dir|incremental|build_jobs)|rust(up_home|up_toolchain|flags|c_wrapper|_backtrace)|sccache_dir|cc|cxx|(c|cxx|cpp|ld)flags|include|lib|libpath|libclang_path|llvm_config_path|pkg_config_path|openssl_(dir|lib_dir|include_dir)|vcpkg_root|cmake_\\w+_path|protoc|(vs|vc)installdir|vctools\\w+dir|windowssdk\\w*dir|chocolateyinstall',
].join('|')})$`, 'i');

/** Command-line options for a tool: any of them may carry a password (`-DrepoPassword=...`). */
const OPTIONS = /^(java_tool_options|maven_opts|gradle_opts|goflags|node_options)$/i;
const LOGIN_OPTION = /(auth|token|passw|secret|credential|api_?key|_key)[\w.-]*[=:\s]/i;
/** An npm setting may be the login itself (`npm_config__authToken`, `npm_config__password`). */
const LOGIN = /auth|token|passw|secret|otp|_key$|_cert$/i;
/** `https://user:password@...`: a private package index. A proxy's stays, or nothing could be downloaded. */
const HAS_LOGIN = /:\/\/[^/\s@]*:[^/\s@]+@|:\/\/[^/\s@:]{16,}@/;

/** Whether the owner's `pass` names this variable; Windows takes no notice of the case. */
export const letThrough = (pass, name) => pass.some((p) => p === name || (process.platform === 'win32' && p.toLowerCase() === name.toLowerCase()));
/** Whether it is a tool's: one that is held back all the same holds a login. */
export const isToolEnv = (name) => PASSES.test(name);

const passes = (name, value, pass) => letThrough(pass, name)
  || (PASSES.test(name) && !(/^npm_config_/i.test(name) && LOGIN.test(name)) && !(OPTIONS.test(name) && LOGIN_OPTION.test(value)) && (/_proxy$/i.test(name) || !HAS_LOGIN.test(value)));

/**
 * What a project's command gets: `own` over what passes of `from`.
 *
 * @param {string[]} pass names the owner lets through besides
 * @param {Record<string, string|undefined>} [own] what the board and the recipe set; `undefined` takes a variable out
 */
export function appEnv(pass, own = {}, from = process.env) {
  const env = Object.fromEntries(Object.entries(from).filter(([name, value]) => passes(name, value, pass)));
  for (const [name, value] of Object.entries(own)) {
    // Windows reads `Path` and `PATH` as one: only the last one said may stay.
    if (process.platform === 'win32') for (const key of Object.keys(env)) if (key.toLowerCase() === name.toLowerCase()) delete env[key];
    if (value === undefined) delete env[name]; else env[name] = value;
  }
  return env;
}

/** The names, never the values, of what {@link appEnv} keeps from a project's commands. */
export const withheldEnv = (pass = [], from = process.env) => Object.entries(from).filter(([name, value]) => !passes(name, value, pass)).map(([name]) => name).sort();
