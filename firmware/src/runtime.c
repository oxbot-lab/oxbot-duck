#include <stddef.h>
#include <stdint.h>
#include <string.h>
void *memcpy(void *restrict dst,const void *restrict src,size_t n)
{ unsigned char *d=dst;const unsigned char *s=src;while(n--)*d++=*s++;return dst; }
void *memset(void *dst,int value,size_t n)
{ unsigned char *d=dst;while(n--)*d++=(unsigned char)value;return dst; }
void *memmove(void *dst,const void *src,size_t n)
{
    unsigned char *d=dst;const unsigned char *s=src;
    if((uintptr_t)d<(uintptr_t)s) { for(size_t i=0;i<n;++i)d[i]=s[i]; }
    else { while(n) { --n;d[n]=s[n]; } }
    return dst;
}
int memcmp(const void *a,const void *b,size_t n)
{ const unsigned char *x=a,*y=b;for(size_t i=0;i<n;++i)if(x[i]!=y[i])return (int)x[i]-(int)y[i];return 0; }
size_t strlen(const char *s) { size_t n=0;while(s[n])++n;return n; }
