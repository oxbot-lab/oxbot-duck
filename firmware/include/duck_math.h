#ifndef DUCK_MATH_H
#define DUCK_MATH_H
/* The transcendental functions the controller and the on-board calibration
 * need; the firmware links no libm. Host tests use the same code, so they test
 * what the board runs. */

/* e^x for the policy's ELU, within about 2 float ulp; 0 below -87.3. */
float duck_expf(float x);
/* Square root of a non-negative double (0 for x <= 0), within 1 ulp. */
double duck_sqrt(double x);
/* atan2 in double, within about 3 ulp; 0 for (0, 0). */
double duck_atan2(double y, double x);

#endif
