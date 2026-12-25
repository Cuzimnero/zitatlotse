"""Use Windows DPAPI for local secrets and CNG for RSA signature verification."""

import ctypes
from ctypes import wintypes
from hashlib import sha256
from struct import pack


class DataBlob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]


def protect_credentials(data: bytes, decrypt=False) -> bytes:
    crypt = ctypes.WinDLL("crypt32.dll", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32.dll")
    transform = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    pointer = ctypes.POINTER(DataBlob)
    transform.argtypes = [pointer, ctypes.c_void_p, pointer, ctypes.c_void_p,
                          ctypes.c_void_p, wintypes.DWORD, pointer]
    transform.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    buffer = ctypes.create_string_buffer(data)
    original = DataBlob(len(data), ctypes.addressof(buffer))
    result = DataBlob()
    # Bind to this Windows user and prevent prompts from the headless service.
    if not transform(ctypes.byref(original), None, None, None, None, 1, ctypes.byref(result)):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        kernel.LocalFree(result.data)


def verify_rs256(modulus: bytes, exponent: bytes, message: bytes, signature: bytes) -> bool:
    bcrypt = ctypes.WinDLL("bcrypt.dll")
    handle = ctypes.c_void_p
    pointer = ctypes.POINTER(handle)
    dword = wintypes.DWORD
    bcrypt.BCryptOpenAlgorithmProvider.argtypes = [pointer, wintypes.LPCWSTR, wintypes.LPCWSTR, dword]
    bcrypt.BCryptCloseAlgorithmProvider.argtypes = [handle, dword]
    bcrypt.BCryptImportKeyPair.argtypes = [handle, handle, wintypes.LPCWSTR, pointer, ctypes.c_char_p, dword, dword]
    bcrypt.BCryptDestroyKey.argtypes = [handle]
    bcrypt.BCryptVerifySignature.argtypes = [handle, ctypes.POINTER(wintypes.LPCWSTR), ctypes.c_char_p,
                                             dword, ctypes.c_char_p, dword, dword]
    provider, key = handle(), handle()
    if bcrypt.BCryptOpenAlgorithmProvider(ctypes.byref(provider), "RSA", None, 0) != 0:
        raise OSError("Unable to initialize Windows RSA verification")
    try:
        # BCRYPT_RSAKEY_BLOB (RSA1 magic), then big-endian exponent and modulus.
        blob = pack("<6I", 0x31415352, len(modulus) * 8, len(exponent), len(modulus), 0, 0) + exponent + modulus
        if bcrypt.BCryptImportKeyPair(provider, None, "RSAPUBLICBLOB", ctypes.byref(key), blob, len(blob), 0) != 0:
            return False
        try:
            digest = sha256(message).digest()
            padding_algorithm = wintypes.LPCWSTR("SHA256")
            return bcrypt.BCryptVerifySignature(key, ctypes.byref(padding_algorithm), digest, len(digest),
                                                 signature, len(signature), 2) == 0  # BCRYPT_PAD_PKCS1
        finally:
            bcrypt.BCryptDestroyKey(key)
    finally:
        bcrypt.BCryptCloseAlgorithmProvider(provider, 0)
