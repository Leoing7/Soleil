#pragma once
#include <stddef.h>
#include <stdint.h>

int sshdeck_bcrypt_pbkdf(const uint8_t *pass, size_t passlen,
                         const uint8_t *salt, size_t saltlen,
                         uint8_t *key, size_t keylen, unsigned int rounds);
