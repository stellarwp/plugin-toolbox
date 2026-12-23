# check-min-php-platform

Verifies that the minimum PHP version declared in `composer.json` (`require.php`) matches the
minimum PHP version enforced by `vendor/composer/platform_check.php`, failing the step on any
mismatch.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `working-directory` | no | `.` | Directory containing `composer.json` and `vendor/composer/platform_check.php`. |

## Supported constraints

Handles Composer `require.php` constraints including `>=`, `>`, `^`, `~`, wildcards (`*`, `x`, `X`),
hyphen ranges (`8.1 - 8.3`), OR branches (`^7.4 || ^8.0`), and `!=` exclusions (`>=7.4 !=7.4.0`).

## Tests

Run `node --test tests/actions/check-min-php-platform/check.test.js`.
