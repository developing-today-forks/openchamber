#include <node_api.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <io.h>
#elif defined(__APPLE__)
#include <fcntl.h>
#include <limits.h>
#else
#include <limits.h>
#include <unistd.h>
#endif

static napi_value throw_path_error(napi_env env, const char *message) {
  napi_throw_error(env, "EIO", message);
  return NULL;
}

static napi_value opened_file_path(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1) {
    napi_throw_type_error(env, "EINVAL", "openedFilePath requires a file descriptor");
    return NULL;
  }
  int32_t fd = -1;
  if (napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) {
    napi_throw_type_error(env, "EINVAL", "file descriptor must be a non-negative integer");
    return NULL;
  }

#if defined(_WIN32)
  intptr_t raw_handle = _get_osfhandle(fd);
  if (raw_handle == -1) return throw_path_error(env, "Unable to resolve opened file handle");
  HANDLE handle = (HANDLE)raw_handle;
  DWORD needed = GetFinalPathNameByHandleW(handle, NULL, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (needed == 0) return throw_path_error(env, "Unable to resolve opened file handle");
  WCHAR *wide = (WCHAR *)calloc((size_t)needed + 1, sizeof(WCHAR));
  if (!wide) return throw_path_error(env, "Unable to allocate opened file path");
  DWORD written = GetFinalPathNameByHandleW(handle, wide, needed + 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (written == 0 || written > needed) {
    free(wide);
    return throw_path_error(env, "Unable to resolve opened file handle");
  }
  const WCHAR *normalized = wide;
  if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
    normalized = wide + 8;
  }
  int prefix_unc = normalized != wide;
  int utf8_size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized, -1, NULL, 0, NULL, NULL);
  if (utf8_size <= 0) {
    free(wide);
    return throw_path_error(env, "Unable to encode opened file path");
  }
  char *utf8 = (char *)malloc((size_t)utf8_size + (prefix_unc ? 3 : 1));
  if (!utf8) {
    free(wide);
    return throw_path_error(env, "Unable to allocate opened file path");
  }
  if (prefix_unc) {
    utf8[0] = '\\'; utf8[1] = '\\';
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, normalized, -1, utf8 + 2, utf8_size, NULL, NULL);
  } else if (wcsncmp(wide, L"\\\\?\\", 4) == 0) {
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide + 4, -1, utf8, utf8_size, NULL, NULL);
  } else {
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide, -1, utf8, utf8_size, NULL, NULL);
  }
  napi_value result;
  napi_status status = napi_create_string_utf8(env, utf8, NAPI_AUTO_LENGTH, &result);
  free(utf8);
  free(wide);
  return status == napi_ok ? result : throw_path_error(env, "Unable to return opened file path");
#elif defined(__APPLE__)
  char buffer[PATH_MAX];
  if (fcntl(fd, F_GETPATH, buffer) != 0) return throw_path_error(env, "Unable to resolve opened file handle");
  napi_value result;
  return napi_create_string_utf8(env, buffer, NAPI_AUTO_LENGTH, &result) == napi_ok
    ? result : throw_path_error(env, "Unable to return opened file path");
#else
  char link_path[64];
  char buffer[PATH_MAX + 1];
  int link_size = snprintf(link_path, sizeof(link_path), "/proc/self/fd/%d", fd);
  if (link_size <= 0 || (size_t)link_size >= sizeof(link_path)) {
    return throw_path_error(env, "Unable to resolve opened file handle");
  }
  ssize_t length = readlink(link_path, buffer, PATH_MAX);
  if (length < 0 || length >= PATH_MAX) return throw_path_error(env, "Unable to resolve opened file handle");
  static const char deleted_suffix[] = " (deleted)";
  if (length >= (ssize_t)(sizeof(deleted_suffix) - 1) &&
      memcmp(buffer + length - (sizeof(deleted_suffix) - 1), deleted_suffix, sizeof(deleted_suffix) - 1) == 0) {
    return throw_path_error(env, "Opened file has no unambiguous canonical path");
  }
  buffer[length] = '\0';
  napi_value result;
  return napi_create_string_utf8(env, buffer, NAPI_AUTO_LENGTH, &result) == napi_ok
    ? result : throw_path_error(env, "Unable to return opened file path");
#endif
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "openedFilePath", NAPI_AUTO_LENGTH, opened_file_path, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "openedFilePath", fn) != napi_ok) {
    return NULL;
  }
  return exports;
}

NAPI_MODULE(opened_file_path, initialize)
